const zh = {
  title: '实时语音', on: '开启麦克风', off: '关闭麦克风', starting: '正在启动…', stop: '急停', approve: '确认执行', reject: '取消', open: '打开面板',
  idle: '空闲', transcribing: '识别中', thinking: '思考中', acting: '执行中', confirming: '等待确认', listening: '正在聆听', hearing: '听到说话',
  offline: '与 DSH 的连接已断开，正在重连…', silence: '停顿多久算一句', target: '控制目标', session: '桌面授权会话', newest: '最新会话',
  access: '权限', full: '完全访问，不询问', ask: '敏感操作先确认',
  auto: '自动', chromium: '通用浏览器', ego: 'ego 浏览器', desktop: '桌面应用', placeholder: '也可以直接输入指令', send: '执行', empty: '打开麦克风，说出要做的事。说“停”可立即停止。',
  confirmTitle: '需要你确认', program: '查看详情', asr: '语音识别', dismiss: '关闭', busy: '运行中',
  desktopHint: '首次操作某个应用时会请你授权一次；选“始终允许”后不再询问。',
  enableFast: '开启快速操作',
  fastPermission: '快速操作需要在系统设置中允许 DeepSeek Harness 使用辅助功能和屏幕录制。',
  'mic-denied': '麦克风权限被拒绝，请在系统或浏览器设置中允许。', 'mic-missing': '没有找到麦克风。', 'mic-ended': '麦克风已断开。',
}
export type TextKey = keyof typeof zh
const en: Record<TextKey, string> = {
  title: 'Realtime voice', on: 'Turn on microphone', off: 'Turn off microphone', starting: 'Starting…', stop: 'Stop', approve: 'Confirm', reject: 'Cancel', open: 'Open panel',
  idle: 'Idle', transcribing: 'Recognising', thinking: 'Thinking', acting: 'Acting', confirming: 'Waiting for you', listening: 'Listening', hearing: 'Hearing speech',
  offline: 'Disconnected from DSH, reconnecting…', silence: 'Pause that ends a sentence', target: 'Control', session: 'Session for desktop access', newest: 'Newest session',
  access: 'Permission', full: 'Full access, never ask', ask: 'Confirm risky actions',
  auto: 'Automatic', chromium: 'Browser', ego: 'ego browser', desktop: 'Desktop apps', placeholder: 'Or type an instruction', send: 'Run', empty: 'Turn on the microphone and say what to do. Say “stop” to stop at once.',
  confirmTitle: 'Confirmation needed', program: 'Show details', asr: 'Speech recognition', dismiss: 'Dismiss', busy: 'running',
  desktopHint: 'The first time an app is used you are asked for access. Choose “Always allow” to be asked only once.',
  enableFast: 'Enable fast control',
  fastPermission: 'Fast control needs DeepSeek Harness allowed under Accessibility and Screen Recording.',
  'mic-denied': 'Microphone access was denied. Allow it in the system or browser settings.', 'mic-missing': 'No microphone was found.', 'mic-ended': 'The microphone was disconnected.',
}
export function t(key: TextKey): string {
  const language = document.documentElement.lang || navigator.language
  return (language.toLowerCase().startsWith('zh') ? zh : en)[key]
}
export const isTextKey = (value: string): value is TextKey => Object.hasOwn(zh, value)
