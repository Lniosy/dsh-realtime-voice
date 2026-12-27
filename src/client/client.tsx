/** Browser entry: a main panel, its sidebar icon, and a floating control shown while other views are open. */
import type { Context } from '@deepseek-ai/cordis'
import { useEffect, useRef, useState, useSyncExternalStore, type FormEvent, type ReactNode } from 'react'
import { ACCESS, TARGETS, type Access, type ConfirmRequest, type Target } from '../protocol.ts'
import { VoiceClient, type ClientState } from './store.ts'
import { CSS } from './styles.ts'
import { isTextKey, t } from './text.ts'

const PANEL_ID = 'realtime-voice'
const STYLE_ID = 'dsh-realtime-voice-styles'

/** The few host services used here, typed locally because their packages ship no stable public types. */
interface Slots {
  inject(name: string, register: () => unknown): void
  register(options: Record<string, unknown>, component: (props: never) => ReactNode): () => void
}
interface Layout { selectPanel(id: string | null): void }
interface SessionList { byId: Record<string, { displayTitle?: string } | undefined> }
interface RootProps { useSessions?: <T>(selector: (state: SessionList) => T) => T }

const time = new Intl.DateTimeFormat(undefined, { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false })

export const name = 'dsh-realtime-voice'
export const inject = ['slots', 'layout']

export function apply(ctx: Context): void {
  const { slots, layout } = ctx as unknown as { slots: Slots; layout: Layout }
  const client = new VoiceClient()
  /** Mounted panels; the floating control hides while one is visible. */
  let panels = 0
  const panelListeners = new Set<() => void>()
  const panelMounted = (delta: number): void => { panels += delta; for (const listener of panelListeners) listener() }

  ctx.effect(() => {
    const style = document.createElement('style')
    style.id = STYLE_ID
    style.textContent = CSS
    document.head.append(style)
    client.connect()
    return async () => { style.remove(); await client.dispose() }
  }, 'realtime-voice: client')

  const useClient = (): ClientState => useSyncExternalStore(client.subscribe, client.getSnapshot)

  function Status({ state }: { state: ClientState }): ReactNode {
    const phase = state.voice?.phase ?? 'idle'
    const label = phase !== 'idle' ? t(phase) : state.heard ? t('hearing') : state.mic === 'on' ? t('listening') : t('idle')
    const live = phase === 'confirming' ? 'wait' : phase !== 'idle' ? 'busy' : state.mic === 'on' ? 'on' : 'off'
    return <span className="rtv-status" role="status"><i className="rtv-dot" data-live={live} />{label}</span>
  }

  function MicButton({ state }: { state: ClientState }): ReactNode {
    return state.mic === 'off'
      ? <button type="button" className="rtv-primary" disabled={!state.connected} onClick={() => { void client.startMic() }}>{t('on')}</button>
      : <button type="button" onClick={() => { void client.stopMic() }}>{state.mic === 'starting' ? t('starting') : t('off')}</button>
  }

  function Confirm({ request }: { request: ConfirmRequest }): ReactNode {
    return (
      <section className="rtv-confirm" role="alertdialog" aria-label={t('confirmTitle')}>
        <strong>{t('confirmTitle')}：{request.summary}</strong>
        <span className="rtv-note">{request.reason}</span>
        {request.detail === undefined ? null : <details><summary>{t('program')}</summary><pre>{request.detail}</pre></details>}
        <div className="rtv-row">
          {request.choices ? request.choices.map((choice, index) => (
            <button key={choice.id} type="button" className={index === 0 ? 'rtv-primary' : undefined}
              onClick={() => { client.answer(request.id, choice.id) }}>{choice.label}</button>
          )) : <>
            <button type="button" className="rtv-primary" onClick={() => { client.answer(request.id, true) }}>{t('approve')}</button>
            <button type="button" onClick={() => { client.answer(request.id, false) }}>{t('reject')}</button>
          </>}
        </div>
      </section>
    )
  }

  function Meter(): ReactNode {
    const bar = useRef<HTMLElement>(null)
    useEffect(() => {
      client.onLevel((level) => { if (bar.current) bar.current.style.transform = `scaleX(${level})` })
      return () => { client.onLevel(undefined) }
    }, [])
    return <div className="rtv-meter" aria-hidden="true"><i ref={bar} /></div>
  }

  function Panel({ useSessions }: RootProps): ReactNode {
    const state = useClient()
    // The hook is supplied by the host for the lifetime of the component, so the call order never changes.
    const titles = useSessions?.(sessions => sessions.byId)
    const [draft, setDraft] = useState('')
    const log = useRef<HTMLOListElement>(null)
    const pinned = useRef(true)
    useEffect(() => { panelMounted(1); return () => { panelMounted(-1) } }, [])
    const voice = state.voice
    useEffect(() => { if (pinned.current && log.current) log.current.scrollTop = log.current.scrollHeight }, [voice?.entries])
    const submit = (event: FormEvent): void => {
      event.preventDefault()
      if (draft.trim() === '') return
      client.say(draft)
      setDraft('')
    }
    const silence = state.silenceMs ?? voice?.vad.silenceMs ?? 500
    const usesDesktop = voice?.target === 'desktop' || voice?.target === 'auto'
    const problems = voice ? [
      voice.capabilities.asr.available ? null : `${t('asr')}: ${voice.capabilities.asr.detail}`,
      voice.target !== 'auto' && !voice.capabilities[voice.target].available ? `${t(voice.target)}: ${voice.capabilities[voice.target].detail}` : null,
      voice.target === 'auto' && !voice.capabilities.chromium.available ? `${t('chromium')}: ${voice.capabilities.chromium.detail}` : null,
      voice.target === 'auto' && !voice.capabilities.desktop.available ? `${t('desktop')}: ${voice.capabilities.desktop.detail}` : null,
    ].filter(item => item !== null) : []
    return (
      <div className="rtv rtv-panel">
        <div className="rtv-row">
          <h1>{t('title')}</h1><Status state={state} /><span style={{ flex: 1 }} />
          <MicButton state={state} />
          <button type="button" className="rtv-danger" onClick={() => { client.stop() }}>{t('stop')}</button>
        </div>
        <Meter />
        {!state.connected && voice ? <div className="rtv-note" role="alert">{t('offline')}</div> : null}
        {state.error === null ? null : (
          <div className="rtv-alert" role="alert"><span>{isTextKey(state.error) ? t(state.error) : state.error}</span>
            <button type="button" onClick={() => { client.clearError() }}>{t('dismiss')}</button></div>
        )}
        {voice?.confirm ? <Confirm request={voice.confirm} /> : null}
        <div className="rtv-row">
          <label className="rtv-field"><span>{t('target')}</span>
            <select value={voice?.target ?? 'auto'} onChange={(event) => { client.choose({ target: event.target.value as Target }) }}>
              {TARGETS.map(target => <option key={target} value={target}>{t(target)}</option>)}
            </select></label>
          <label className="rtv-field"><span>{t('access')}</span>
            <select value={voice?.access ?? 'full'} onChange={(event) => { client.choose({ access: event.target.value as Access }) }}>
              {ACCESS.map(mode => <option key={mode} value={mode}>{t(mode)}</option>)}
            </select></label>
          {usesDesktop ? (
            <label className="rtv-field"><span>{t('session')}</span>
              <select value={voice.sessionId ?? ''} onChange={(event) => { client.choose({ sessionId: event.target.value || null }) }}>
                <option value="">{t('newest')}</option>
                {voice.sessions.map(session => (
                  <option key={session.id} value={session.id}>{titles?.[session.id]?.displayTitle ?? session.id.slice(0, 8)}{session.busy ? ` (${t('busy')})` : ''}</option>
                ))}
              </select></label>
          ) : null}
          <label className="rtv-field"><span>{t('silence')}：{(silence / 1000).toFixed(1)} s</span>
            <input type="range" min={300} max={2000} step={100} value={silence} onChange={(event) => { client.setSilence(Number(event.target.value)) }} /></label>
        </div>
        {problems.map(problem => <div key={problem} className="rtv-note">{problem}</div>)}
        {voice && !voice.capabilities.fast.available && /权限|permission|Accessibility|Screen Recording|辅助功能|屏幕录制/.test(voice.capabilities.fast.detail)
          ? <div className="rtv-note">{t('fastPermission')} <button type="button" onClick={() => { client.enableFast() }}>{t('enableFast')}</button></div>
          : null}
        {usesDesktop && voice.access === 'ask' && voice.capabilities.desktop.available ? <div className="rtv-note">{t('desktopHint')}</div> : null}
        <ol className="rtv-log" ref={log} onScroll={(event) => {
          const { scrollTop, scrollHeight, clientHeight } = event.currentTarget
          pinned.current = scrollHeight - scrollTop - clientHeight < 40
        }}>
          {voice?.entries.length ? voice.entries.map(entry => (
            <li key={entry.id} data-kind={entry.kind} data-status={entry.status}><time>{time.format(entry.at)}</time><span>{entry.text}</span></li>
          )) : <li className="rtv-note">{t('empty')}</li>}
        </ol>
        <form className="rtv-say" onSubmit={submit}>
          <input type="text" value={draft} placeholder={t('placeholder')} aria-label={t('placeholder')} onChange={(event) => { setDraft(event.target.value) }} />
          <button type="submit" disabled={draft.trim() === '' || !state.connected}>{t('send')}</button>
        </form>
      </div>
    )
  }

  function Floating(): ReactNode {
    const state = useClient()
    const visible = useSyncExternalStore((listener) => { panelListeners.add(listener); return () => { panelListeners.delete(listener) } }, () => panels > 0)
    if (visible || (state.mic === 'off' && (state.voice?.phase ?? 'idle') === 'idle')) return null
    return (
      <div className="rtv rtv-float">
        {state.voice?.confirm ? <Confirm request={state.voice.confirm} /> : null}
        <div className="rtv-row">
          <Status state={state} />
          <button type="button" onClick={() => { layout.selectPanel(PANEL_ID) }}>{t('open')}</button>
          {state.mic === 'off' ? null : <MicButton state={state} />}
          <button type="button" className="rtv-danger" onClick={() => { client.stop() }}>{t('stop')}</button>
        </div>
      </div>
    )
  }

  function Icon({ size = 16 }: { size?: number }): ReactNode {
    return (
      <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" aria-hidden="true">
        <rect x="9" y="3" width="6" height="11" rx="3" /><path d="M5.5 11.5a6.5 6.5 0 0 0 13 0M12 18v3" />
      </svg>
    )
  }

  slots.inject('sidebar.panellist', () => slots.register({ name: 'sidebar.panellist', id: PANEL_ID, order: 30, label: () => t('title') }, Icon))
  slots.inject('main', () => slots.register({ name: 'main', key: PANEL_ID }, Panel))
  slots.inject('shell.overlay', () => slots.register({ name: 'shell.overlay', id: PANEL_ID, order: 50 }, Floating))
}
