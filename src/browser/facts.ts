/**
 * Page-side element inspection shared by both browser backends.
 *
 * Kept as source text: bundlers and test runners may inject helpers into compiled functions, and those helpers do
 * not exist inside the page.
 */
import { UNKNOWN_ELEMENT, type ElementFacts } from '../agent/actions.ts'

export const FACTS_SOURCE = String.raw`function (start) {
  if (!start || start.nodeType !== 1) return null;
  if (/^(IFRAME|FRAME|OBJECT|EMBED)$/.test(start.tagName)) return null;
  var el = start.closest('button,a[href],input,textarea,select,summary,label,[role=button],[role=link],[role=menuitem],[role=tab],[contenteditable=""],[contenteditable=true]') || start;
  if (el.tagName === 'LABEL' && el.control) el = el.control;
  var clean = function (v) { return String(v || '').replace(/\s+/g, ' ').trim().slice(0, 200); };
  var tag = el.tagName.toLowerCase();
  var type = tag === 'input' || tag === 'button' ? String(el.type || '').toLowerCase() : '';
  var button = tag === 'button' || (tag === 'input' && /^(submit|button|image|reset)$/.test(type));
  var multiline = tag === 'textarea' || el.isContentEditable === true;
  var editable = multiline || (tag === 'input' && !/^(submit|button|image|reset|checkbox|radio|file|range|color)$/.test(type));
  var labelled = clean((el.getAttribute('aria-labelledby') || '').split(/\s+/).map(function (id) {
    var node = id && el.ownerDocument.getElementById(id); return node ? node.textContent : '';
  }).join(' '));
  var image = el.querySelector && el.querySelector('img[alt],svg title');
  var parts = [clean(el.getAttribute('aria-label')), labelled,
    editable ? clean(el.labels && el.labels[0] && el.labels[0].textContent) || clean(el.placeholder) || clean(el.name) : clean(el.innerText || el.textContent),
    button && tag === 'input' ? clean(el.value || el.alt) : '', clean(el.title), image ? clean(image.alt || image.textContent) : ''];
  var name = parts.filter(function (v, i) { return v && parts.indexOf(v) === i; }).join(' | ').slice(0, 300);
  var form = el.form || (el.closest && el.closest('form'));
  var hint = function (node) {
    return [node.type, node.name, node.id, node.getAttribute('role'), node.getAttribute('aria-label'), node.placeholder].join(' ');
  };
  var isSearch = function (node) { return /\b(search|searchbox|query|keyword|keywords|q|wd|kw)\b|搜索|搜一下|查找/i.test(hint(node)); };
  var search = false;
  if (!multiline || tag === 'textarea') {
    var fields = form ? Array.prototype.filter.call(form.elements, function (f) {
      return /^(INPUT|TEXTAREA|SELECT)$/.test(f.tagName) && !/^(hidden|submit|button|image|reset|checkbox|radio)$/.test(f.type || '');
    }) : [];
    var post = !!form && String(form.getAttribute('method') || '').toLowerCase() === 'post';
    if (form) search = !post && fields.length === 1 && (isSearch(fields[0]) || form.getAttribute('role') === 'search');
    else search = editable && isSearch(el);
  }
  var auto = String(el.getAttribute('autocomplete') || '').toLowerCase();
  return { known: true, tag: tag, type: type, role: clean(el.getAttribute('role')), name: name,
    submits: !!form && ((tag === 'button' && type === 'submit') || (tag === 'input' && /^(submit|image)$/.test(type))),
    search: search, editable: editable, multiline: multiline,
    sensitive: type === 'password' || /cc-|one-time-code|password/.test(auto),
    url: String(el.ownerDocument.location.href) };
}`

/** Accept only a well-formed page answer; a hostile page may tamper with its own prototypes. */
export function toFacts(value: unknown): ElementFacts {
  if (typeof value !== 'object' || value === null) return UNKNOWN_ELEMENT
  const raw = value as Record<string, unknown>
  for (const key of ['tag', 'type', 'role', 'name', 'url']) if (typeof raw[key] !== 'string') return UNKNOWN_ELEMENT
  for (const key of ['submits', 'search', 'editable', 'multiline', 'sensitive']) if (typeof raw[key] !== 'boolean') return UNKNOWN_ELEMENT
  return raw.known === true ? value as ElementFacts : UNKNOWN_ELEMENT
}

/** Collects the values that must never reach the model, including fields inside open shadow roots. */
export const SECRETS_SOURCE = `(function () {
  var found = [];
  (function visit(root) {
    root.querySelectorAll('*').forEach(function (el) {
      if (el.shadowRoot) visit(el.shadowRoot);
      if (el.tagName !== 'INPUT' || !el.value) return;
      if (el.type === 'password' || /cc-|one-time-code|password/i.test(el.getAttribute('autocomplete') || '')) found.push(el.value);
    });
  })(document);
  return found;
})()`

const FIELD = /^(\s*- (?:textbox|searchbox|combobox|spinbutton)\b.*?\[ref=[^\]]+\](?: \[[^\]]*\])*): (.+)$/

/**
 * Hide secret field values in a Playwright snapshot, which prints password inputs in clear text.
 * With `secrets` undefined the secrets are unknown, so every field value is hidden.
 */
export function maskSecrets(snapshot: string, secrets: readonly string[] | undefined): string {
  const normal = (value: string): string => value.replace(/\s+/g, ' ').trim()
  const hidden = new Set(secrets?.map(normal))
  let masked = snapshot.split('\n').map((line) => {
    const match = FIELD.exec(line)
    if (!match) return line
    let value = match[2] as string
    if (value.startsWith('"')) { try { value = JSON.parse(value) as string } catch { return `${match[1]}: [hidden]` } }
    return secrets === undefined || hidden.has(normal(value)) ? `${match[1]}: [hidden]` : line
  }).join('\n')
  // The same secret may be echoed elsewhere; short values would match ordinary text.
  for (const secret of hidden) if (secret.length >= 6) masked = masked.replaceAll(secret, '[hidden]')
  return masked
}

/** Same protection for ego snapshots, which print a field value as a quoted line or attribute. */
export function maskQuoted(snapshot: string, secrets: readonly string[]): string {
  let masked = snapshot
  for (const secret of new Set(secrets.map(value => value.replace(/\s+/g, ' ').trim()).filter(Boolean))) {
    masked = masked.replaceAll(JSON.stringify(secret), '"[hidden]"')
    if (secret.length >= 6) masked = masked.replaceAll(secret, '[hidden]')
  }
  return masked
}
