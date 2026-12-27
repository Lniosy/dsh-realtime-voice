/* Long-lived desktop helper: newline JSON on stdin/stdout, no files, no network. */
#import <AppKit/AppKit.h>
#import <ApplicationServices/ApplicationServices.h>
#import <ScreenCaptureKit/ScreenCaptureKit.h>
#import <Vision/Vision.h>
#import <CoreImage/CoreImage.h>
#import <CoreMedia/CoreMedia.h>
#import <CoreVideo/CoreVideo.h>
#import <libproc.h>
#import <sys/sysctl.h>
#import <mach/mach_time.h>
#import <stdio.h>
#import <stdlib.h>
#import <string.h>
#import <unistd.h>
#import <math.h>

static const NSTimeInterval kAXDeadline = 0.250;
static const float kAXMessageTimeout = 0.04f;
static const NSUInteger kMaxElements = 250;
static const NSUInteger kFewLabels = 8;
static const CGFloat kFrameSlop = 2.0;

static dispatch_queue_t gWork;
static dispatch_queue_t gWrite;
static NSMutableSet<NSNumber *> *gCancelled;
static NSLock *gCancelLock;
static volatile int gRunning = 1;

static NSArray *gAppCache;
static NSLock *gAppLock;
static int gAppRefreshing = 0;

static NSDictionary *gView;
static NSMutableDictionary<NSNumber *, id> *gAXRefs;
static NSMutableSet<NSNumber *> *gSecureIds;
static pid_t gViewPid = 0;
static CGWindowID gViewWindow = 0;
static CGRect gViewFrame;
static NSString *gViewId;

static void writeJSON(NSDictionary *obj) {
  dispatch_sync(gWrite, ^{
    NSError *error = nil;
    NSData *data = [NSJSONSerialization dataWithJSONObject:obj options:0 error:&error];
    if (!data) return;
    fwrite(data.bytes, 1, data.length, stdout);
    fputc('\n', stdout);
    fflush(stdout);
  });
}

static void replyResult(id reqId, id result) {
  writeJSON(@{ @"id": reqId ?: [NSNull null], @"result": result ?: [NSNull null] });
}

static void replyError(id reqId, NSString *code, NSString *message) {
  writeJSON(@{ @"id": reqId ?: [NSNull null], @"error": @{ @"code": code, @"message": message } });
}

static BOOL isCancelled(NSNumber *reqId) {
  if (!reqId) return NO;
  [gCancelLock lock];
  BOOL hit = [gCancelled containsObject:reqId];
  [gCancelLock unlock];
  return hit;
}

static void markCancelled(NSNumber *reqId) {
  if (!reqId) return;
  [gCancelLock lock];
  [gCancelled addObject:reqId];
  [gCancelLock unlock];
}

static NSTimeInterval nowSec(void) {
  return [NSDate timeIntervalSinceReferenceDate];
}

static pid_t parentPid(pid_t pid) {
  struct kinfo_proc info;
  size_t size = sizeof(info);
  int mib[4] = { CTL_KERN, KERN_PROC, KERN_PROC_PID, pid };
  if (sysctl(mib, 4, &info, &size, NULL, 0) != 0) return 0;
  return info.kp_eproc.e_ppid;
}

static NSString *pidPath(pid_t pid) {
  char path[PROC_PIDPATHINFO_MAXSIZE];
  int n = proc_pidpath(pid, path, sizeof(path));
  return n > 0 ? @(path) : nil;
}

static NSString *appBundleOf(NSString *path) {
  if (!path) return nil;
  NSRange r = [path rangeOfString:@".app/" options:NSCaseInsensitiveSearch];
  if (r.location == NSNotFound) {
    if ([path.lowercaseString hasSuffix:@".app"]) return path;
    return nil;
  }
  return [path substringToIndex:r.location + 4];
}

static NSSet<NSNumber *> *hostPids(void) {
  NSMutableSet *pids = [NSMutableSet set];
  NSString *outer = nil;
  pid_t walk = getpid();
  for (int i = 0; i < 48 && walk > 0; i++) {
    [pids addObject:@(walk)];
    NSString *bundle = appBundleOf(pidPath(walk));
    if (bundle) outer = bundle;
    pid_t next = parentPid(walk);
    if (next == walk) break;
    walk = next;
  }
  if (!outer) return pids;
  int mib[4] = { CTL_KERN, KERN_PROC, KERN_PROC_ALL, 0 };
  size_t size = 0;
  if (sysctl(mib, 4, NULL, &size, NULL, 0) != 0 || size == 0) return pids;
  struct kinfo_proc *list = malloc(size);
  if (!list) return pids;
  if (sysctl(mib, 4, list, &size, NULL, 0) == 0) {
    int count = (int)(size / sizeof(struct kinfo_proc));
    for (int i = 0; i < count; i++) {
      pid_t pid = list[i].kp_proc.p_pid;
      NSString *path = pidPath(pid);
      if (path && [path hasPrefix:outer]) [pids addObject:@(pid)];
    }
  }
  free(list);
  return pids;
}

static BOOL axTrusted(BOOL prompt) {
  NSDictionary *opts = @{ (__bridge NSString *)kAXTrustedCheckOptionPrompt: @(prompt) };
  return AXIsProcessTrustedWithOptions((__bridge CFDictionaryRef)opts);
}

static BOOL screenTrusted(BOOL prompt) {
  if (@available(macOS 10.15, *)) {
    if (prompt) return CGRequestScreenCaptureAccess();
    return CGPreflightScreenCaptureAccess();
  }
  return YES;
}

static void axTimeout(AXUIElementRef el) {
  if (el) AXUIElementSetMessagingTimeout(el, kAXMessageTimeout);
}

static id axCopy(AXUIElementRef el, CFStringRef attr) {
  if (!el) return nil;
  CFTypeRef value = NULL;
  if (AXUIElementCopyAttributeValue(el, attr, &value) != kAXErrorSuccess || !value) return nil;
  return CFBridgingRelease(value);
}

static NSString *axString(AXUIElementRef el, CFStringRef attr) {
  id value = axCopy(el, attr);
  return [value isKindOfClass:[NSString class]] ? value : nil;
}

static BOOL axBool(AXUIElementRef el, CFStringRef attr) {
  id value = axCopy(el, attr);
  return [value isKindOfClass:[NSNumber class]] && [value boolValue];
}

static BOOL axPoint(AXUIElementRef el, CGPoint *out) {
  id value = axCopy(el, kAXPositionAttribute);
  if (!value || CFGetTypeID((__bridge CFTypeRef)value) != AXValueGetTypeID()) return NO;
  return AXValueGetValue((__bridge AXValueRef)value, kAXValueCGPointType, out);
}

static BOOL axSize(AXUIElementRef el, CGSize *out) {
  id value = axCopy(el, kAXSizeAttribute);
  if (!value || CFGetTypeID((__bridge CFTypeRef)value) != AXValueGetTypeID()) return NO;
  return AXValueGetValue((__bridge AXValueRef)value, kAXValueCGSizeType, out);
}

static BOOL axFrame(AXUIElementRef el, CGRect *out) {
  CGPoint p; CGSize s;
  if (!axPoint(el, &p) || !axSize(el, &s)) return NO;
  *out = CGRectMake(p.x, p.y, s.width, s.height);
  return YES;
}

static BOOL rectVisible(CGRect box, CGRect window) {
  if (box.size.width < 2 || box.size.height < 2) return NO;
  return CGRectIntersectsRect(box, window);
}

static BOOL hasPress(AXUIElementRef el) {
  CFArrayRef names = NULL;
  if (AXUIElementCopyActionNames(el, &names) != kAXErrorSuccess || !names) return NO;
  NSArray *list = CFBridgingRelease(names);
  return [list containsObject:(__bridge NSString *)kAXPressAction];
}

static BOOL roleEditable(NSString *role) {
  return [role isEqualToString:@"AXTextField"] || [role isEqualToString:@"AXTextArea"]
    || [role isEqualToString:@"AXSearchField"] || [role isEqualToString:@"AXComboBox"];
}

static BOOL roleSecure(NSString *role, AXUIElementRef el) {
  if ([role isEqualToString:@"AXSecureTextField"]) return YES;
  NSString *sub = axString(el, kAXSubroleAttribute);
  return [sub isEqualToString:@"AXSecureTextField"];
}

static NSString *axLabel(AXUIElementRef el, BOOL secure) {
  NSString *title = axString(el, kAXTitleAttribute);
  if (title.length) return title;
  NSString *desc = axString(el, kAXDescriptionAttribute);
  if (desc.length) return desc;
  NSString *help = axString(el, kAXHelpAttribute);
  if (help.length) return help;
  if (secure) return @"";
  NSString *value = axString(el, kAXValueAttribute);
  return value.length ? value : @"";
}

static NSArray *axChildren(AXUIElementRef el) {
  id kids = axCopy(el, kAXVisibleChildrenAttribute);
  if (![kids isKindOfClass:[NSArray class]] || [kids count] == 0) kids = axCopy(el, kAXChildrenAttribute);
  return [kids isKindOfClass:[NSArray class]] ? kids : @[];
}

static CGFloat backingScaleForRect(CGRect frame) {
  NSPoint mid = NSMakePoint(CGRectGetMidX(frame), CGRectGetMidY(frame));
  // AX/CG frames are top-left; NSScreen is bottom-left.
  CGFloat maxY = 0;
  for (NSScreen *screen in NSScreen.screens) maxY = MAX(maxY, NSMaxY(screen.frame));
  NSPoint cocoa = NSMakePoint(mid.x, maxY - mid.y);
  for (NSScreen *screen in NSScreen.screens) {
    if (NSPointInRect(cocoa, screen.frame) || NSIntersectsRect(screen.frame, NSMakeRect(frame.origin.x, maxY - CGRectGetMaxY(frame), frame.size.width, frame.size.height))) {
      return screen.backingScaleFactor;
    }
  }
  return NSScreen.mainScreen.backingScaleFactor ?: 2.0;
}

static NSDictionary *windowInfo(CGWindowID windowId, CGRect *frameOut, pid_t *pidOut) {
  CFArrayRef list = CGWindowListCopyWindowInfo(kCGWindowListOptionIncludingWindow, windowId);
  NSArray *windows = CFBridgingRelease(list);
  NSDictionary *info = windows.firstObject;
  if (!info) return nil;
  CGRect bounds = CGRectZero;
  CGRectMakeWithDictionaryRepresentation((__bridge CFDictionaryRef)info[(id)kCGWindowBounds], &bounds);
  if (frameOut) *frameOut = bounds;
  if (pidOut) *pidOut = [info[(id)kCGWindowOwnerPID] intValue];
  return info;
}

static NSDictionary *frontWindow(void) {
  NSSet *host = hostPids();
  CFArrayRef list = CGWindowListCopyWindowInfo(kCGWindowListOptionOnScreenOnly | kCGWindowListExcludeDesktopElements, kCGNullWindowID);
  NSArray *windows = CFBridgingRelease(list);
  for (NSDictionary *info in windows) {
    NSNumber *layer = info[(id)kCGWindowLayer];
    if (layer.intValue != 0) continue;
    NSNumber *alpha = info[(id)kCGWindowAlpha];
    if (alpha && alpha.doubleValue < 0.1) continue;
    pid_t pid = [info[(id)kCGWindowOwnerPID] intValue];
    if ([host containsObject:@(pid)]) continue;
    CGRect bounds = CGRectZero;
    CGRectMakeWithDictionaryRepresentation((__bridge CFDictionaryRef)info[(id)kCGWindowBounds], &bounds);
    if (bounds.size.width < 40 || bounds.size.height < 40) continue;
    return info;
  }
  return nil;
}

static AXUIElementRef copyAXWindow(pid_t pid, CGRect frame) {
  AXUIElementRef app = AXUIElementCreateApplication(pid);
  if (!app) return NULL;
  axTimeout(app);
  NSArray *windows = axCopy(app, kAXWindowsAttribute);
  AXUIElementRef best = NULL;
  CGFloat bestScore = CGFLOAT_MAX;
  for (id item in windows) {
    AXUIElementRef win = (__bridge AXUIElementRef)item;
    axTimeout(win);
    CGRect box;
    if (!axFrame(win, &box)) continue;
    CGFloat score = fabs(box.origin.x - frame.origin.x) + fabs(box.origin.y - frame.origin.y)
      + fabs(box.size.width - frame.size.width) + fabs(box.size.height - frame.size.height);
    if (score < bestScore) { bestScore = score; best = win; }
  }
  AXUIElementRef chosen = NULL;
  if (best && bestScore < 24) chosen = (AXUIElementRef)CFRetain(best);
  else {
    AXUIElementRef focused = (__bridge AXUIElementRef)axCopy(app, kAXFocusedWindowAttribute);
    if (focused) chosen = (AXUIElementRef)CFRetain(focused);
  }
  CFRelease(app);
  return chosen;
}

static void walkAX(AXUIElementRef el, CGRect window, NSTimeInterval deadline, NSMutableArray *out,
                   NSMutableArray *secureBoxes, NSMutableDictionary *refs, NSUInteger *nextId, int depth) {
  if (!el || out.count >= kMaxElements || nowSec() > deadline || depth > 40) return;
  axTimeout(el);
  if (axBool(el, kAXHiddenAttribute)) return;
  NSString *role = axString(el, kAXRoleAttribute) ?: @"";
  BOOL secure = roleSecure(role, el);
  CGRect box = CGRectZero;
  BOOL hasBox = axFrame(el, &box);
  if (hasBox && !rectVisible(box, CGRectInset(window, -8, -8)) && depth > 0) {
    // Still walk children: some containers report empty frames.
    if (box.size.width >= 2 && box.size.height >= 2) return;
  }
  BOOL editable = roleEditable(role) || axBool(el, CFSTR("AXValueWritable"));
  BOOL pressable = hasPress(el);
  NSString *label = axLabel(el, secure);
  BOOL useful = pressable || editable || label.length > 0;
  if (useful && hasBox && rectVisible(box, window) && ![role isEqualToString:@"AXWindow"] && ![role isEqualToString:@"AXApplication"]) {
    NSUInteger ident = (*nextId)++;
    NSString *shortRole = [role hasPrefix:@"AX"] ? [role substringFromIndex:2] : role;
    [out addObject:@{
      @"id": @(ident),
      @"role": shortRole.length ? shortRole : @"Unknown",
      @"text": secure ? @"" : label,
      @"source": @"ax",
      @"editable": @(editable),
      @"box": @[ @(box.origin.x), @(box.origin.y), @(box.size.width), @(box.size.height) ],
      @"secure": @(secure),
    }];
    refs[@(ident)] = (__bridge id)el;
    if (secure) [secureBoxes addObject:[NSValue valueWithRect:NSRectFromCGRect(box)]];
  } else if (secure && hasBox) {
    [secureBoxes addObject:[NSValue valueWithRect:NSRectFromCGRect(box)]];
  }
  if (out.count >= kMaxElements || nowSec() > deadline) return;
  for (id child in axChildren(el)) {
    walkAX((__bridge AXUIElementRef)child, window, deadline, out, secureBoxes, refs, nextId, depth + 1);
    if (out.count >= kMaxElements || nowSec() > deadline) return;
  }
}

@interface FrameGrabber : NSObject <SCStreamOutput>
@property (nonatomic) CGImageRef image;
@property (nonatomic) dispatch_semaphore_t ready;
@end

@implementation FrameGrabber
- (void)stream:(SCStream *)stream didOutputSampleBuffer:(CMSampleBufferRef)sampleBuffer ofType:(SCStreamOutputType)type {
  if (type != SCStreamOutputTypeScreen || self.image) return;
  CVImageBufferRef buf = CMSampleBufferGetImageBuffer(sampleBuffer);
  if (!buf) return;
  CIImage *ci = [CIImage imageWithCVPixelBuffer:buf];
  CIContext *ctx = [CIContext contextWithOptions:nil];
  CGImageRef img = [ctx createCGImage:ci fromRect:ci.extent];
  if (img) {
    self.image = img;
    dispatch_semaphore_signal(self.ready);
  }
}
@end

static CGImageRef captureWithStream(SCContentFilter *filter, SCStreamConfiguration *config, NSError **errorOut) {
  FrameGrabber *grabber = [[FrameGrabber alloc] init];
  grabber.ready = dispatch_semaphore_create(0);
  SCStream *stream = [[SCStream alloc] initWithFilter:filter configuration:config delegate:nil];
  NSError *error = nil;
  dispatch_queue_t queue = dispatch_queue_create("voice-helper.capture", DISPATCH_QUEUE_SERIAL);
  if (![stream addStreamOutput:grabber type:SCStreamOutputTypeScreen sampleHandlerQueue:queue error:&error]) {
    if (errorOut) *errorOut = error;
    return NULL;
  }
  dispatch_semaphore_t started = dispatch_semaphore_create(0);
  __block NSError *startError = nil;
  [stream startCaptureWithCompletionHandler:^(NSError *startErr) {
    startError = startErr;
    dispatch_semaphore_signal(started);
  }];
  dispatch_semaphore_wait(started, dispatch_time(DISPATCH_TIME_NOW, (int64_t)(1.0 * NSEC_PER_SEC)));
  error = startError;
  if (!error) dispatch_semaphore_wait(grabber.ready, dispatch_time(DISPATCH_TIME_NOW, (int64_t)(1.0 * NSEC_PER_SEC)));
  dispatch_semaphore_t stopped = dispatch_semaphore_create(0);
  [stream stopCaptureWithCompletionHandler:^(NSError *stopErr) { dispatch_semaphore_signal(stopped); }];
  dispatch_semaphore_wait(stopped, dispatch_time(DISPATCH_TIME_NOW, (int64_t)(0.5 * NSEC_PER_SEC)));
  if (errorOut) *errorOut = error;
  return grabber.image;
}

static CGImageRef captureWindow(CGWindowID windowId, CGRect frame, NSError **errorOut) {
  __block CGImageRef image = NULL;
  __block NSError *error = nil;
  dispatch_semaphore_t ready = dispatch_semaphore_create(0);
  [SCShareableContent getShareableContentWithCompletionHandler:^(SCShareableContent *content, NSError *err) {
    if (err || !content) { error = err; dispatch_semaphore_signal(ready); return; }
    SCWindow *match = nil;
    for (SCWindow *win in content.windows) {
      if (win.windowID == windowId) { match = win; break; }
    }
    if (!match) { dispatch_semaphore_signal(ready); return; }
    SCContentFilter *filter = [[SCContentFilter alloc] initWithDesktopIndependentWindow:match];
    SCStreamConfiguration *config = [[SCStreamConfiguration alloc] init];
    CGFloat scale = backingScaleForRect(frame);
    config.width = (size_t)MAX(1, llround(frame.size.width * scale));
    config.height = (size_t)MAX(1, llround(frame.size.height * scale));
    config.showsCursor = NO;
    config.pixelFormat = kCVPixelFormatType_32BGRA;
    if (@available(macOS 14.0, *)) {
      [SCScreenshotManager captureImageWithFilter:filter configuration:config completionHandler:^(CGImageRef captured, NSError *capErr) {
        if (captured) image = CGImageRetain(captured);
        error = capErr;
        dispatch_semaphore_signal(ready);
      }];
    } else {
      image = captureWithStream(filter, config, &error);
      dispatch_semaphore_signal(ready);
    }
  }];
  dispatch_semaphore_wait(ready, dispatch_time(DISPATCH_TIME_NOW, (int64_t)(2.0 * NSEC_PER_SEC)));
  if (errorOut) *errorOut = error;
  return image;
}

static NSArray *ocrImage(CGImageRef image, CGRect window, CGFloat scale, NSArray *secureBoxes) {
  if (!image) return @[];
  VNRecognizeTextRequest *req = [[VNRecognizeTextRequest alloc] init];
  req.recognitionLevel = VNRequestTextRecognitionLevelAccurate;
  req.recognitionLanguages = @[ @"zh-Hans", @"en-US" ];
  req.usesLanguageCorrection = YES;
  VNImageRequestHandler *handler = [[VNImageRequestHandler alloc] initWithCGImage:image options:@{}];
  NSError *error = nil;
  [handler performRequests:@[ req ] error:&error];
  if (error) return @[];
  size_t iw = CGImageGetWidth(image), ih = CGImageGetHeight(image);
  NSMutableArray *rows = [NSMutableArray array];
  for (VNRecognizedTextObservation *obs in req.results) {
    VNRecognizedText *top = [[obs topCandidates:1] firstObject];
    NSString *text = top.string;
    if (text.length == 0) continue;
    CGRect bb = obs.boundingBox; // Vision: origin bottom-left, normalized
    CGFloat x = window.origin.x + bb.origin.x * (iw / scale);
    CGFloat y = window.origin.y + (1.0 - bb.origin.y - bb.size.height) * (ih / scale);
    CGFloat w = bb.size.width * (iw / scale);
    CGFloat h = bb.size.height * (ih / scale);
    CGRect box = CGRectMake(x, y, w, h);
    BOOL secret = NO;
    for (NSValue *item in secureBoxes) {
      if (CGRectIntersectsRect(box, item.rectValue)) { secret = YES; break; }
    }
    if (secret) continue;
    [rows addObject:@{ @"text": text, @"box": @[ @(x), @(y), @(w), @(h) ] }];
  }
  return rows;
}

static BOOL boxesClose(NSArray *a, NSArray *b) {
  CGRect ra = CGRectMake([a[0] doubleValue], [a[1] doubleValue], [a[2] doubleValue], [a[3] doubleValue]);
  CGRect rb = CGRectMake([b[0] doubleValue], [b[1] doubleValue], [b[2] doubleValue], [b[3] doubleValue]);
  CGRect inter = CGRectIntersection(ra, rb);
  if (CGRectIsNull(inter) || CGRectIsEmpty(inter)) return NO;
  CGFloat ia = inter.size.width * inter.size.height;
  CGFloat ua = ra.size.width * ra.size.height + rb.size.width * rb.size.height - ia;
  return ua > 0 && ia / ua > 0.4;
}

static NSString *foldText(NSString *s) {
  return [[s lowercaseString] stringByReplacingOccurrencesOfString:@" " withString:@""];
}

static NSArray *mergeOCR(NSArray *ax, NSArray *ocr, NSUInteger startId) {
  NSMutableArray *out = [ax mutableCopy];
  NSUInteger ident = startId;
  for (NSDictionary *row in ocr) {
    BOOL dup = NO;
    for (NSDictionary *have in ax) {
      if (boxesClose(have[@"box"], row[@"box"]) && [foldText(have[@"text"]) isEqualToString:foldText(row[@"text"])]) { dup = YES; break; }
      if (boxesClose(have[@"box"], row[@"box"]) && [have[@"text"] length] > 0) { dup = YES; break; }
    }
    if (dup) continue;
    [out addObject:@{
      @"id": @(ident++),
      @"role": @"Text",
      @"text": row[@"text"],
      @"source": @"ocr",
      @"editable": @NO,
      @"box": row[@"box"],
    }];
    if (out.count >= kMaxElements) break;
  }
  return out;
}

static NSUInteger usefulLabels(NSArray *elements) {
  NSUInteger n = 0;
  for (NSDictionary *el in elements) if ([el[@"text"] length] > 0) n++;
  return n;
}

static void addAppNames(NSMutableDictionary *byId, NSString *bundleId, NSString *name, NSString *path) {
  if (bundleId.length == 0) return;
  NSMutableDictionary *app = byId[bundleId];
  if (!app) {
    app = [@{ @"name": name ?: bundleId, @"bundleId": bundleId, @"names": [NSMutableSet set] } mutableCopy];
    byId[bundleId] = app;
  }
  NSMutableSet *names = app[@"names"];
  if (name.length) [names addObject:name];
  if (path) {
    NSString *file = path.lastPathComponent.stringByDeletingPathExtension;
    if (file.length) [names addObject:file];
    NSString *display = [[NSFileManager defaultManager] displayNameAtPath:path];
    if (display.length) [names addObject:display.stringByDeletingPathExtension];
    NSBundle *bundle = [NSBundle bundleWithPath:path];
    NSString *bundleName = [bundle objectForInfoDictionaryKey:@"CFBundleName"];
    NSString *displayName = [bundle objectForInfoDictionaryKey:@"CFBundleDisplayName"];
    NSDictionary *loc = bundle.localizedInfoDictionary;
    if (bundleName.length) [names addObject:bundleName];
    if (displayName.length) [names addObject:displayName];
    if ([loc[@"CFBundleName"] length]) [names addObject:loc[@"CFBundleName"]];
    if ([loc[@"CFBundleDisplayName"] length]) [names addObject:loc[@"CFBundleDisplayName"]];
    if (!app[@"name"] || [app[@"name"] isEqualToString:bundleId]) {
      app[@"name"] = displayName.length ? displayName : (bundleName.length ? bundleName : file);
    }
  }
}

static void scanAppsDir(NSString *dir, int depth, NSMutableDictionary *byId) {
  NSArray *items = [[NSFileManager defaultManager] contentsOfDirectoryAtPath:dir error:nil];
  for (NSString *item in items) {
    NSString *path = [dir stringByAppendingPathComponent:item];
    BOOL isDir = NO;
    if (![[NSFileManager defaultManager] fileExistsAtPath:path isDirectory:&isDir] || !isDir) continue;
    if ([item.pathExtension.lowercaseString isEqualToString:@"app"]) {
      NSBundle *bundle = [NSBundle bundleWithPath:path];
      NSString *bid = bundle.bundleIdentifier;
      NSString *name = [bundle objectForInfoDictionaryKey:@"CFBundleDisplayName"]
        ?: [bundle objectForInfoDictionaryKey:@"CFBundleName"]
        ?: item.stringByDeletingPathExtension;
      addAppNames(byId, bid, name, path);
    } else if (depth < 1) {
      scanAppsDir(path, depth + 1, byId);
    }
  }
}

static NSArray *scanApps(void) {
  NSMutableDictionary *byId = [NSMutableDictionary dictionary];
  NSMutableArray *roots = [NSMutableArray arrayWithObjects:@"/Applications", @"/System/Applications", nil];
  NSString *homeApps = [NSHomeDirectory() stringByAppendingPathComponent:@"Applications"];
  [roots addObject:homeApps];
  for (NSString *root in roots) scanAppsDir(root, 0, byId);
  for (NSRunningApplication *app in NSWorkspace.sharedWorkspace.runningApplications) {
    if (app.activationPolicy != NSApplicationActivationPolicyRegular) continue;
    addAppNames(byId, app.bundleIdentifier, app.localizedName, app.bundleURL.path);
  }
  NSMutableArray *out = [NSMutableArray array];
  for (NSMutableDictionary *app in byId.allValues) {
    NSArray *names = [[app[@"names"] allObjects] sortedArrayUsingSelector:@selector(compare:)];
    [out addObject:@{ @"name": app[@"name"], @"bundleId": app[@"bundleId"], @"names": names }];
  }
  [out sortUsingComparator:^NSComparisonResult(NSDictionary *a, NSDictionary *b) {
    return [a[@"name"] compare:b[@"name"]];
  }];
  return out;
}

static void refreshAppsBackground(void) {
  [gAppLock lock];
  if (gAppRefreshing) { [gAppLock unlock]; return; }
  gAppRefreshing = 1;
  [gAppLock unlock];
  dispatch_async(dispatch_get_global_queue(QOS_CLASS_UTILITY, 0), ^{
    NSArray *fresh = scanApps();
    [gAppLock lock];
    gAppCache = fresh;
    gAppRefreshing = 0;
    [gAppLock unlock];
  });
}

static BOOL framesEqual(CGRect a, CGRect b) {
  return fabs(a.origin.x - b.origin.x) <= kFrameSlop && fabs(a.origin.y - b.origin.y) <= kFrameSlop
    && fabs(a.size.width - b.size.width) <= kFrameSlop && fabs(a.size.height - b.size.height) <= kFrameSlop;
}

static BOOL waitFrontmost(pid_t pid, NSTimeInterval timeout) {
  NSTimeInterval end = nowSec() + timeout;
  while (nowSec() < end) {
    NSRunningApplication *front = NSWorkspace.sharedWorkspace.frontmostApplication;
    if (front.processIdentifier == pid) return YES;
    usleep(15000);
  }
  return NSWorkspace.sharedWorkspace.frontmostApplication.processIdentifier == pid;
}

static BOOL activatePid(pid_t pid) {
  NSRunningApplication *app = [NSRunningApplication runningApplicationWithProcessIdentifier:pid];
  if (!app) return NO;
  [app activateWithOptions:NSApplicationActivateIgnoringOtherApps];
  return waitFrontmost(pid, 0.8);
}

static CGPoint boxCenter(NSArray *box) {
  return CGPointMake([box[0] doubleValue] + [box[2] doubleValue] / 2.0, [box[1] doubleValue] + [box[3] doubleValue] / 2.0);
}

static void postMouse(CGPoint p, CGEventType type, CGMouseButton button, int clickCount) {
  CGEventRef ev = CGEventCreateMouseEvent(NULL, type, p, button);
  if (!ev) return;
  CGEventSetIntegerValueField(ev, kCGMouseEventClickState, clickCount);
  CGEventPost(kCGHIDEventTap, ev);
  CFRelease(ev);
}

static void clickAt(CGPoint p, BOOL right, BOOL dbl) {
  CGMouseButton button = right ? kCGMouseButtonRight : kCGMouseButtonLeft;
  CGEventType down = right ? kCGEventRightMouseDown : kCGEventLeftMouseDown;
  CGEventType up = right ? kCGEventRightMouseUp : kCGEventLeftMouseUp;
  postMouse(p, kCGEventMouseMoved, button, 1);
  postMouse(p, down, button, 1);
  postMouse(p, up, button, 1);
  if (dbl) {
    postMouse(p, down, button, 2);
    postMouse(p, up, button, 2);
  }
}

static void typeUnicode(NSString *text) {
  NSUInteger len = text.length;
  if (len == 0) return;
  UniChar *buf = malloc(len * sizeof(UniChar));
  [text getCharacters:buf range:NSMakeRange(0, len)];
  CGEventRef down = CGEventCreateKeyboardEvent(NULL, 0, true);
  CGEventRef up = CGEventCreateKeyboardEvent(NULL, 0, false);
  CGEventKeyboardSetUnicodeString(down, len, buf);
  CGEventKeyboardSetUnicodeString(up, len, buf);
  CGEventPost(kCGHIDEventTap, down);
  CGEventPost(kCGHIDEventTap, up);
  CFRelease(down);
  CFRelease(up);
  free(buf);
}

static void postKey(CGKeyCode code, CGEventFlags flags) {
  CGEventRef down = CGEventCreateKeyboardEvent(NULL, code, true);
  CGEventRef up = CGEventCreateKeyboardEvent(NULL, code, false);
  CGEventSetFlags(down, flags);
  CGEventSetFlags(up, flags);
  CGEventPost(kCGHIDEventTap, down);
  CGEventPost(kCGHIDEventTap, up);
  CFRelease(down);
  CFRelease(up);
}

static CGKeyCode keyCodeFor(NSString *name, BOOL *ok) {
  static NSDictionary *map;
  static dispatch_once_t once;
  dispatch_once(&once, ^{
    map = @{
      @"a": @0, @"s": @1, @"d": @2, @"f": @3, @"h": @4, @"g": @5, @"z": @6, @"x": @7, @"c": @8, @"v": @9,
      @"b": @11, @"q": @12, @"w": @13, @"e": @14, @"r": @15, @"y": @16, @"t": @17, @"1": @18, @"2": @19,
      @"3": @20, @"4": @21, @"6": @22, @"5": @23, @"=": @24, @"9": @25, @"7": @26, @"-": @27, @"8": @28,
      @"0": @29, @"]": @30, @"o": @31, @"u": @32, @"[": @33, @"i": @34, @"p": @35, @"return": @36, @"enter": @36,
      @"l": @37, @"j": @38, @"'": @39, @"k": @40, @";": @41, @"\\": @42, @",": @43, @"/": @44, @"n": @45,
      @"m": @46, @".": @47, @"tab": @48, @"space": @49, @"delete": @51, @"backspace": @51, @"escape": @53, @"esc": @53,
      @"left": @123, @"right": @124, @"down": @125, @"up": @126,
    };
  });
  NSNumber *code = map[name.lowercaseString];
  *ok = code != nil;
  return code.unsignedShortValue;
}

static BOOL parseCombo(NSString *combo, CGKeyCode *code, CGEventFlags *flags) {
  NSArray *parts = [combo.lowercaseString componentsSeparatedByString:@"+"];
  CGEventFlags f = 0;
  NSString *key = nil;
  for (NSString *raw in parts) {
    NSString *p = [raw stringByTrimmingCharactersInSet:NSCharacterSet.whitespaceCharacterSet];
    if ([p isEqualToString:@"cmd"] || [p isEqualToString:@"command"] || [p isEqualToString:@"meta"]) f |= kCGEventFlagMaskCommand;
    else if ([p isEqualToString:@"ctrl"] || [p isEqualToString:@"control"]) f |= kCGEventFlagMaskControl;
    else if ([p isEqualToString:@"alt"] || [p isEqualToString:@"option"] || [p isEqualToString:@"opt"]) f |= kCGEventFlagMaskAlternate;
    else if ([p isEqualToString:@"shift"]) f |= kCGEventFlagMaskShift;
    else key = p;
  }
  if (!key) return NO;
  BOOL ok = NO;
  *code = keyCodeFor(key, &ok);
  *flags = f;
  return ok;
}

static NSDictionary *elementById(NSInteger elementId) {
  for (NSDictionary *el in gView[@"elements"]) {
    if ([el[@"id"] integerValue] == elementId) return el;
  }
  return nil;
}

static BOOL windowStillSame(NSString **reason) {
  if (!gView) { if (reason) *reason = @"no view"; return NO; }
  CGRect frame; pid_t pid = 0;
  NSDictionary *info = windowInfo(gViewWindow, &frame, &pid);
  if (!info) { if (reason) *reason = @"window gone"; return NO; }
  if (pid != gViewPid || !framesEqual(frame, gViewFrame)) { if (reason) *reason = @"window moved"; return NO; }
  return YES;
}

static NSString *ocrCrop(CGRect box) {
  NSError *error = nil;
  CGImageRef image = captureWindow(gViewWindow, gViewFrame, &error);
  if (!image) return nil;
  CGFloat scale = backingScaleForRect(gViewFrame);
  CGFloat x = (box.origin.x - gViewFrame.origin.x) * scale;
  CGFloat y = (box.origin.y - gViewFrame.origin.y) * scale;
  CGFloat w = box.size.width * scale, h = box.size.height * scale;
  CGRect crop = CGRectIntersection(CGRectMake(x, y, w, h), CGRectMake(0, 0, CGImageGetWidth(image), CGImageGetHeight(image)));
  NSString *text = nil;
  if (!CGRectIsEmpty(crop) && crop.size.width >= 2 && crop.size.height >= 2) {
    CGImageRef piece = CGImageCreateWithImageInRect(image, crop);
    NSArray *rows = ocrImage(piece, CGRectMake(0, 0, crop.size.width / scale, crop.size.height / scale), scale, @[]);
    CGImageRelease(piece);
    NSMutableArray *parts = [NSMutableArray array];
    for (NSDictionary *row in rows) [parts addObject:row[@"text"]];
    text = [parts componentsJoinedByString:@""];
  }
  CGImageRelease(image);
  return text;
}

static BOOL labelStillSame(NSDictionary *el) {
  NSString *source = el[@"source"];
  NSString *want = el[@"text"] ?: @"";
  if ([source isEqualToString:@"ax"]) {
    id ref = gAXRefs[el[@"id"]];
    if (!ref) return NO;
    AXUIElementRef ax = (__bridge AXUIElementRef)ref;
    axTimeout(ax);
    NSString *role = axString(ax, kAXRoleAttribute) ?: @"";
    BOOL secure = roleSecure(role, ax);
    NSString *now = axLabel(ax, secure);
    if (secure) now = @"";
    return [foldText(now) isEqualToString:foldText(want)] || (want.length == 0 && now.length == 0);
  }
  NSArray *box = el[@"box"];
  CGRect rect = CGRectMake([box[0] doubleValue], [box[1] doubleValue], [box[2] doubleValue], [box[3] doubleValue]);
  NSString *now = ocrCrop(rect);
  if (!now) return NO;
  return [foldText(now) containsString:foldText(want)] || [foldText(want) containsString:foldText(now)];
}

static BOOL prepareAction(NSDictionary *params, NSNumber *reqId, NSDictionary **elOut, BOOL needElement, NSInteger elementId, NSString **code, NSString **message) {
  if (isCancelled(reqId)) { *code = @"NOT_ACTED"; *message = @"cancelled"; return NO; }
  if (!axTrusted(NO)) { *code = @"NOT_ACTED"; *message = @"未授予辅助功能权限 / Accessibility permission is not granted"; return NO; }
  NSString *viewId = params[@"viewId"];
  if (![viewId isKindOfClass:[NSString class]] || ![viewId isEqualToString:gViewId]) {
    *code = @"STALE_VIEW"; *message = @"view is no longer current"; return NO;
  }
  NSString *why = nil;
  if (!windowStillSame(&why)) { *code = @"STALE_VIEW"; *message = why; return NO; }
  NSDictionary *el = nil;
  if (needElement) {
    el = elementById(elementId);
    if (!el) { *code = @"STALE_VIEW"; *message = @"element missing"; return NO; }
    if (!labelStillSame(el)) { *code = @"STALE_VIEW"; *message = @"element label changed"; return NO; }
  }
  if (isCancelled(reqId)) { *code = @"NOT_ACTED"; *message = @"cancelled"; return NO; }
  if (!activatePid(gViewPid)) { *code = @"NOT_ACTED"; *message = @"无法将目标应用置于前台 / target app is not frontmost"; return NO; }
  if (isCancelled(reqId)) { *code = @"NOT_ACTED"; *message = @"cancelled"; return NO; }
  if (elOut) *elOut = el;
  return YES;
}

static NSDictionary *stripSecure(NSDictionary *el) {
  NSMutableDictionary *copy = [el mutableCopy];
  [copy removeObjectForKey:@"secure"];
  return copy;
}

static void handleStatus(id reqId, BOOL prompt) {
  BOOL ax = axTrusted(prompt);
  BOOL screen = screenTrusted(prompt);
  replyResult(reqId, @{ @"accessibility": @(ax), @"screenRecording": @(screen), @"platform": @"darwin" });
}

static void handleApps(id reqId) {
  [gAppLock lock];
  NSArray *cache = gAppCache;
  [gAppLock unlock];
  if (!cache) {
    cache = scanApps();
    [gAppLock lock];
    gAppCache = cache;
    [gAppLock unlock];
  } else {
    refreshAppsBackground();
  }
  replyResult(reqId, cache);
}

static void handleOpen(id reqId, NSDictionary *params) {
  NSNumber *nid = [reqId isKindOfClass:[NSNumber class]] ? reqId : nil;
  if (isCancelled(nid)) { replyError(reqId, @"NOT_ACTED", @"cancelled"); return; }
  NSString *bundleId = params[@"bundleId"];
  if (![bundleId isKindOfClass:[NSString class]] || bundleId.length == 0) {
    replyError(reqId, @"NOT_ACTED", @"bundleId missing"); return;
  }
  NSURL *url = [NSWorkspace.sharedWorkspace URLForApplicationWithBundleIdentifier:bundleId];
  if (!url) { replyError(reqId, @"NOT_ACTED", @"app not found"); return; }
  if (isCancelled(nid)) { replyError(reqId, @"NOT_ACTED", @"cancelled"); return; }
  dispatch_semaphore_t done = dispatch_semaphore_create(0);
  __block NSRunningApplication *opened = nil;
  __block NSError *error = nil;
  NSWorkspaceOpenConfiguration *config = [NSWorkspaceOpenConfiguration configuration];
  config.activates = YES;
  [NSWorkspace.sharedWorkspace openApplicationAtURL:url configuration:config completionHandler:^(NSRunningApplication *app, NSError *err) {
    opened = app;
    error = err;
    dispatch_semaphore_signal(done);
  }];
  dispatch_semaphore_wait(done, dispatch_time(DISPATCH_TIME_NOW, (int64_t)(2.0 * NSEC_PER_SEC)));
  if (!opened) { replyError(reqId, @"NOT_ACTED", error.localizedDescription ?: @"open failed"); return; }
  waitFrontmost(opened.processIdentifier, 1.2);
  replyResult(reqId, @{ @"ok": @YES });
}

static void handleObserve(id reqId) {
  NSNumber *nid = [reqId isKindOfClass:[NSNumber class]] ? reqId : nil;
  if (!axTrusted(NO)) { replyError(reqId, @"NOT_ACTED", @"未授予辅助功能权限 / Accessibility permission is not granted"); return; }
  NSDictionary *info = frontWindow();
  if (!info) { replyError(reqId, @"NO_WINDOW", @"没有可观察的前台窗口 / no observable front window"); return; }
  CGRect frame = CGRectZero;
  CGRectMakeWithDictionaryRepresentation((__bridge CFDictionaryRef)info[(id)kCGWindowBounds], &frame);
  pid_t pid = [info[(id)kCGWindowOwnerPID] intValue];
  CGWindowID windowId = [info[(id)kCGWindowNumber] unsignedIntValue];
  NSString *title = info[(id)kCGWindowName] ?: @"";
  NSRunningApplication *running = [NSRunningApplication runningApplicationWithProcessIdentifier:pid];
  NSString *appName = running.localizedName ?: (info[(id)kCGWindowOwnerName] ?: @"");
  NSString *bundleId = running.bundleIdentifier ?: @"";

  NSTimeInterval deadline = nowSec() + kAXDeadline;
  NSMutableArray *elements = [NSMutableArray array];
  NSMutableArray *secureBoxes = [NSMutableArray array];
  NSMutableDictionary *refs = [NSMutableDictionary dictionary];
  NSUInteger nextId = 1;
  AXUIElementRef axWin = copyAXWindow(pid, frame);
  if (axWin) {
    walkAX(axWin, frame, deadline, elements, secureBoxes, refs, &nextId, 0);
    CFRelease(axWin);
  }

  if (usefulLabels(elements) < kFewLabels && screenTrusted(NO) && !isCancelled(nid)) {
    NSError *error = nil;
    CGImageRef image = captureWindow(windowId, frame, &error);
    if (image) {
      CGFloat scale = backingScaleForRect(frame);
      NSArray *ocr = ocrImage(image, frame, scale, secureBoxes);
      CGImageRelease(image);
      NSArray *merged = mergeOCR(elements, ocr, nextId);
      [elements setArray:merged];
    }
  }

  NSMutableArray *clean = [NSMutableArray array];
  NSMutableSet *secureIds = [NSMutableSet set];
  for (NSDictionary *el in elements) {
    if ([el[@"secure"] boolValue]) [secureIds addObject:el[@"id"]];
    [clean addObject:stripSecure(el)];
  }
  gSecureIds = secureIds;

  NSString *viewId = NSUUID.UUID.UUIDString;
  gViewId = viewId;
  gViewPid = pid;
  gViewWindow = windowId;
  gViewFrame = frame;
  gAXRefs = refs;
  gView = @{
    @"id": viewId,
    @"app": appName,
    @"bundleId": bundleId,
    @"title": title,
    @"elements": clean,
  };
  replyResult(reqId, gView);
}

static void handleClick(id reqId, NSDictionary *params) {
  NSNumber *nid = [reqId isKindOfClass:[NSNumber class]] ? reqId : nil;
  NSInteger elementId = [params[@"elementId"] integerValue];
  NSDictionary *el = nil;
  NSString *code = nil, *message = nil;
  if (!prepareAction(params, nid, &el, YES, elementId, &code, &message)) { replyError(reqId, code, message); return; }
  BOOL right = [params[@"right"] boolValue];
  BOOL dbl = [params[@"double"] boolValue];
  BOOL posted = NO;
  if (!right && !dbl && [el[@"source"] isEqualToString:@"ax"]) {
    id ref = gAXRefs[el[@"id"]];
    if (ref && hasPress((__bridge AXUIElementRef)ref)) {
      if (isCancelled(nid)) { replyError(reqId, @"NOT_ACTED", @"cancelled"); return; }
      AXError err = AXUIElementPerformAction((__bridge AXUIElementRef)ref, kAXPressAction);
      if (err == kAXErrorSuccess) { replyResult(reqId, @{ @"ok": @YES }); return; }
    }
  }
  if (isCancelled(nid)) { replyError(reqId, @"NOT_ACTED", @"cancelled"); return; }
  clickAt(boxCenter(el[@"box"]), right, dbl);
  posted = YES;
  (void)posted;
  replyResult(reqId, @{ @"ok": @YES });
}

static AXUIElementRef copyFocused(pid_t pid) {
  AXUIElementRef app = AXUIElementCreateApplication(pid);
  if (!app) return NULL;
  axTimeout(app);
  id focused = axCopy(app, kAXFocusedUIElementAttribute);
  CFRelease(app);
  if (!focused) return NULL;
  return (AXUIElementRef)CFRetain((__bridge AXUIElementRef)focused);
}

static void handleType(id reqId, NSDictionary *params) {
  NSNumber *nid = [reqId isKindOfClass:[NSNumber class]] ? reqId : nil;
  BOOL hasElement = params[@"elementId"] != nil && params[@"elementId"] != [NSNull null];
  NSInteger elementId = hasElement ? [params[@"elementId"] integerValue] : 0;
  NSDictionary *el = nil;
  NSString *code = nil, *message = nil;
  if (!prepareAction(params, nid, &el, hasElement, elementId, &code, &message)) { replyError(reqId, code, message); return; }
  if (hasElement && [gSecureIds containsObject:el[@"id"]]) { replyError(reqId, @"NOT_ACTED", @"拒绝向密码框输入 / refusing to type into a secure field"); return; }
  if (hasElement) {
    if ([el[@"source"] isEqualToString:@"ax"]) {
      id ref = gAXRefs[el[@"id"]];
      if (ref) {
        NSString *role = axString((__bridge AXUIElementRef)ref, kAXRoleAttribute) ?: @"";
        if (roleSecure(role, (__bridge AXUIElementRef)ref)) {
          replyError(reqId, @"NOT_ACTED", @"拒绝向密码框输入 / refusing to type into a secure field"); return;
        }
        AXUIElementSetAttributeValue((__bridge AXUIElementRef)ref, kAXFocusedAttribute, kCFBooleanTrue);
      }
    }
    clickAt(boxCenter(el[@"box"]), NO, NO);
  }
  AXUIElementRef focused = copyFocused(gViewPid);
  if (focused) {
    NSString *role = axString(focused, kAXRoleAttribute) ?: @"";
    BOOL secure = roleSecure(role, focused);
    CFRelease(focused);
    if (secure) { replyError(reqId, @"NOT_ACTED", @"拒绝向密码框输入 / refusing to type into a secure field"); return; }
  }
  NSString *text = params[@"text"];
  if (![text isKindOfClass:[NSString class]]) { replyError(reqId, @"NOT_ACTED", @"text missing"); return; }
  if (isCancelled(nid)) { replyError(reqId, @"NOT_ACTED", @"cancelled"); return; }
  if (NSWorkspace.sharedWorkspace.frontmostApplication.processIdentifier != gViewPid) {
    replyError(reqId, @"NOT_ACTED", @"焦点不在目标应用 / focus is not in the target app"); return;
  }
  typeUnicode(text);
  if (NSWorkspace.sharedWorkspace.frontmostApplication.processIdentifier != gViewPid) {
    replyError(reqId, @"ACTION_UNKNOWN", @"输入后焦点离开目标应用 / focus left the target app after typing"); return;
  }
  if ([params[@"enter"] boolValue]) {
    if (isCancelled(nid)) { replyError(reqId, @"ACTION_UNKNOWN", @"cancelled after typing"); return; }
    postKey(36, 0);
  }
  replyResult(reqId, @{ @"ok": @YES });
}

static void handleKey(id reqId, NSDictionary *params) {
  NSNumber *nid = [reqId isKindOfClass:[NSNumber class]] ? reqId : nil;
  NSString *code = nil, *message = nil;
  if (!prepareAction(params, nid, NULL, NO, 0, &code, &message)) { replyError(reqId, code, message); return; }
  NSString *combo = params[@"combo"];
  CGKeyCode key = 0; CGEventFlags flags = 0;
  if (![combo isKindOfClass:[NSString class]] || !parseCombo(combo, &key, &flags)) {
    replyError(reqId, @"NOT_ACTED", @"unknown key"); return;
  }
  if (isCancelled(nid)) { replyError(reqId, @"NOT_ACTED", @"cancelled"); return; }
  postKey(key, flags);
  replyResult(reqId, @{ @"ok": @YES });
}

static void handleScroll(id reqId, NSDictionary *params) {
  NSNumber *nid = [reqId isKindOfClass:[NSNumber class]] ? reqId : nil;
  NSString *code = nil, *message = nil;
  if (!prepareAction(params, nid, NULL, NO, 0, &code, &message)) { replyError(reqId, code, message); return; }
  int lines = [params[@"lines"] intValue];
  if (lines == 0) { replyError(reqId, @"NOT_ACTED", @"lines must be non-zero"); return; }
  if (isCancelled(nid)) { replyError(reqId, @"NOT_ACTED", @"cancelled"); return; }
  CGPoint p = CGPointMake(CGRectGetMidX(gViewFrame), CGRectGetMidY(gViewFrame));
  CGEventRef move = CGEventCreateMouseEvent(NULL, kCGEventMouseMoved, p, kCGMouseButtonLeft);
  if (move) { CGEventPost(kCGHIDEventTap, move); CFRelease(move); }
  CGEventRef scroll = CGEventCreateScrollWheelEvent(NULL, kCGScrollEventUnitLine, 1, -lines);
  if (scroll) { CGEventPost(kCGHIDEventTap, scroll); CFRelease(scroll); }
  replyResult(reqId, @{ @"ok": @YES });
}

static void handleRequest(NSDictionary *req) {
  id reqId = req[@"id"];
  NSString *method = req[@"method"];
  NSDictionary *params = [req[@"params"] isKindOfClass:[NSDictionary class]] ? req[@"params"] : @{};
  if (![method isKindOfClass:[NSString class]]) { replyError(reqId, @"BAD_REQUEST", @"method missing"); return; }
  if ([method isEqualToString:@"status"]) { handleStatus(reqId, NO); return; }
  if ([method isEqualToString:@"requestPermissions"]) { handleStatus(reqId, YES); return; }
  if ([method isEqualToString:@"apps"]) { handleApps(reqId); return; }
  if ([method isEqualToString:@"open"]) { handleOpen(reqId, params); return; }
  if ([method isEqualToString:@"observe"]) { handleObserve(reqId); return; }
  if ([method isEqualToString:@"click"]) { handleClick(reqId, params); return; }
  if ([method isEqualToString:@"type"]) { handleType(reqId, params); return; }
  if ([method isEqualToString:@"key"]) { handleKey(reqId, params); return; }
  if ([method isEqualToString:@"scroll"]) { handleScroll(reqId, params); return; }
  replyError(reqId, @"BAD_REQUEST", @"unknown method");
}

static void readLoop(void) {
  NSMutableData *buf = [NSMutableData data];
  char chunk[4096];
  while (gRunning) {
    ssize_t n = read(STDIN_FILENO, chunk, sizeof(chunk));
    if (n <= 0) break;
    [buf appendBytes:chunk length:(NSUInteger)n];
    for (;;) {
      const char *bytes = buf.bytes;
      NSUInteger len = buf.length;
      NSUInteger cut = NSNotFound;
      for (NSUInteger i = 0; i < len; i++) if (bytes[i] == '\n') { cut = i; break; }
      if (cut == NSNotFound) break;
      NSData *line = [buf subdataWithRange:NSMakeRange(0, cut)];
      [buf replaceBytesInRange:NSMakeRange(0, cut + 1) withBytes:NULL length:0];
      if (line.length == 0) continue;
      NSError *error = nil;
      id obj = [NSJSONSerialization JSONObjectWithData:line options:0 error:&error];
      if (![obj isKindOfClass:[NSDictionary class]]) continue;
      NSDictionary *req = obj;
      NSString *method = req[@"method"];
      if ([method isEqualToString:@"cancel"]) {
        id target = req[@"params"][@"id"];
        if ([target isKindOfClass:[NSNumber class]]) markCancelled(target);
        replyResult(req[@"id"], @{ @"ok": @YES });
        continue;
      }
      dispatch_async(gWork, ^{ handleRequest(req); });
    }
  }
  gRunning = 0;
  dispatch_async(dispatch_get_main_queue(), ^{
    CFRunLoopStop(CFRunLoopGetMain());
  });
}

int main(void) {
  @autoreleasepool {
    [NSApplication sharedApplication];
    [NSApp setActivationPolicy:NSApplicationActivationPolicyProhibited];
    gWork = dispatch_queue_create("voice-helper.work", DISPATCH_QUEUE_SERIAL);
    gWrite = dispatch_queue_create("voice-helper.write", DISPATCH_QUEUE_SERIAL);
    gCancelled = [NSMutableSet set];
    gCancelLock = [[NSLock alloc] init];
    gAppLock = [[NSLock alloc] init];
    gAXRefs = [NSMutableDictionary dictionary];
    gSecureIds = [NSMutableSet set];
    dispatch_async(dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0), ^{ readLoop(); });
    CFRunLoopRun();
  }
  return 0;
}
