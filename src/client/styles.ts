/** Scoped styles built on DSH theme tokens, with neutral fallbacks. */
export const CSS = `
.rtv{--rtv-line:var(--dsw-alias-border-l2,rgba(128,128,128,.28));--rtv-soft:var(--dsw-alias-bg-layer-2,rgba(128,128,128,.08));--rtv-accent:var(--dsw-alias-brand-primary,#4d6bfe);--rtv-danger:#d92d20;color:inherit;font-size:14px;line-height:1.5}
.rtv *{box-sizing:border-box}
.rtv-panel{height:100%;width:100%;display:flex;flex-direction:column;gap:14px;max-width:820px;margin:0 auto;padding:52px 24px 20px;min-height:0}
.rtv-row{display:flex;align-items:center;gap:10px;flex-wrap:wrap}
.rtv h1{font-size:18px;font-weight:600;margin:0}
.rtv-status{display:inline-flex;align-items:center;gap:7px;opacity:.85}
.rtv-dot{width:9px;height:9px;border-radius:50%;background:#8a8f98;flex:none}
.rtv-dot[data-live=on]{background:#16a34a}.rtv-dot[data-live=busy]{background:var(--rtv-accent)}.rtv-dot[data-live=wait]{background:#e08a00}
.rtv button,.rtv select,.rtv input[type=text]{font:inherit;color:inherit;min-height:34px;border:1px solid var(--rtv-line);border-radius:8px;background:transparent;padding:0 12px}
.rtv select option{color:#111;background:#fff}
.rtv button{cursor:pointer;white-space:nowrap}.rtv button:hover:not(:disabled){background:var(--rtv-soft)}.rtv button:disabled{opacity:.5;cursor:default}
.rtv :is(button,select,input,summary):focus-visible{outline:2px solid var(--rtv-accent);outline-offset:2px}
.rtv button.rtv-primary{background:var(--rtv-accent);border-color:transparent;color:#fff}
.rtv button.rtv-danger{background:var(--rtv-danger);border-color:transparent;color:#fff;font-weight:600}
.rtv-meter{height:4px;border-radius:2px;background:var(--rtv-soft);overflow:hidden}.rtv-meter>i{display:block;height:100%;width:100%;transform:scaleX(0);transform-origin:left;background:#16a34a}
.rtv-field{display:flex;flex-direction:column;gap:4px;font-size:12px;min-width:150px}.rtv-field>span{opacity:.75}
.rtv-note{font-size:12px;opacity:.75;overflow-wrap:anywhere}
.rtv-alert{border:1px solid var(--rtv-danger);border-radius:8px;padding:8px 12px;display:flex;justify-content:space-between;align-items:center;gap:10px}
.rtv-confirm{border:2px solid #e08a00;border-radius:10px;padding:12px 14px;display:flex;flex-direction:column;gap:8px}
.rtv-confirm pre{max-height:220px;overflow:auto;margin:6px 0 0;padding:10px;border-radius:6px;background:var(--rtv-soft);font-size:12px;white-space:pre-wrap;overflow-wrap:anywhere}
.rtv-log{flex:1;min-height:120px;overflow:auto;list-style:none;margin:0;padding:4px 0;border-top:1px solid var(--rtv-line)}
.rtv-log li{display:flex;gap:10px;padding:5px 2px;overflow-wrap:anywhere}.rtv-log time{opacity:.55;font-size:12px;flex:none;font-variant-numeric:tabular-nums;padding-top:1px}
.rtv-log li[data-kind=utterance]{font-weight:600;padding-top:12px}.rtv-log li[data-kind=action]{padding-left:14px;opacity:.88}
.rtv-log li[data-kind=error],.rtv-log li[data-status=failed]{color:var(--rtv-danger)}.rtv-log li[data-status=interrupted]{opacity:.55}
.rtv-say{display:flex;gap:8px}.rtv-say input{flex:1;min-width:0}
.rtv-float{position:fixed;right:20px;bottom:20px;z-index:50;pointer-events:auto;max-width:min(380px,calc(100vw - 40px));display:flex;flex-direction:column;gap:10px;padding:10px 12px;border-radius:12px;border:1px solid var(--rtv-line);background:var(--dsw-alias-bg-layer-1,Canvas);box-shadow:0 6px 24px rgba(0,0,0,.18)}
@media (max-width:640px){.rtv-panel{padding:52px 14px 14px}.rtv-field{flex:1}}
`
