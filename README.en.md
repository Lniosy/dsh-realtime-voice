# dsh-realtime-voice

English | [中文](README.md)

A DeepSeek Harness (DSH) plugin for controlling a browser and desktop apps by voice. The microphone stays on, each pause ends a sentence, and the sentence is carried out.

It is near-real-time, not full duplex: speech is cut at pauses, each segment is recognised as a whole, and a fast language model chooses the actions one step at a time. There is no spoken reply.

To shorten the time from speech to action: the default pause is 500 ms instead of 800 ms; after a 250 ms pause the panel uploads the sentence so far, and when the sentence really ends it only commits that result. When a local desktop helper is available, a desktop instruction first tries to open an app directly, or to take one observation and one model call. Model calls use the lowest reasoning effort the chosen model lists, without changing your DSH session or global model settings.

## Requirements

- DSH `>=0.3.0-rc.5 <0.5.0-0`.
- Node `^24.22.3` or `>=26.13.1`, which DSH itself requires.
- A DSH profile with the Web UI. The panel and the microphone live there.
- Chrome or Edge for the panel and for browser control.
- macOS or Windows for desktop control and for [ego lite](https://github.com/citrolabs/ego-lite). Windows has not been verified.
- A default model selected in DSH, or `model.provider` and `model.model` set in the plugin config.

## Warning: full access is the default

With the default `access: full`, nothing is confirmed. A misheard sentence, or text on a page or in an app, can lead to an irreversible action such as sending, deleting or paying. To be asked first, choose "Confirm risky actions" under "Permission" in the panel, or set `access: ask`. To stop, click Stop, or say "stop" or "停" on its own. Actions already performed are not undone.

## Install

From a local checkout:

```sh
pnpm install   # also builds lib/
dsh plugin --profile <name> add /path/to/dsh-realtime-voice
```

From a tarball:

```sh
pnpm install
pnpm pack      # writes dsh-realtime-voice-0.1.0.tgz
dsh plugin --profile <name> add /path/to/dsh-realtime-voice-0.1.0.tgz
```

`dsh plugin` creates a missing profile without the Web UI. Use an existing Web profile such as `web`, or create one first with `dsh --profile <name> --from-default-profile web`.

Check that the plugin is mounted; the output should contain a `realtime-voice` entry:

```sh
dsh --profile <name> --dump-config
```

## First use

1. Start DSH with `dsh --profile <name>` and open the Web UI on localhost or over HTTPS.
2. Open "Realtime voice" in the sidebar.
3. For desktop control, open a DSH session first.
4. Click "Turn on microphone", allow access, say what to do, then pause.

You can also type an instruction in the panel. The slider sets how long a pause ends a sentence. While another view is open, a floating control shows the status and a Stop button.

## Speech recognition

With the default `asr.provider: auto`:

- If the DSH voice input service is mounted, it is used. It comes with the bundle `@deepseek-ai/dsh-experimental-voice-input-bundle`; enable it under Plugins in the Web UI, in the version that matches your DSH.
- Otherwise the plugin calls the DeepSeek ASR API with the key in the environment variable `DEEPSEEK_API_KEY`.

The plugin never falls back to the mock recogniser, and never falls back from the host service to the cloud: if the host service is mounted but not ready, you get an error.

The host service has its own setting. In the bundle's "Automatic" mode it uses DeepSeek cloud recognition when you are signed in or have an API key configured, and local SenseVoice otherwise. To keep audio on your machine, select the local recogniser in the bundle settings.

The `dsh` launcher reads `DEEPSEEK_API_KEY` from your shell, from `.env` in the directory you start it in, or from `$DSH_HOME/.env` (normally `~/.dsh/.env`). Desktop apps started from the Finder do not see variables set in your shell.

`asr.speculative` is on by default. After a 250 ms pause the panel uploads the sentence so far and recognition starts; if speech resumes, that result is ignored, but the recognition request is not cancelled. Cloud recognition is billed by duration, so a discarded early pass bills the same sentence twice. Set `asr.speculative` to `false` to avoid that extra cost.

## Targets

| Panel option | Controls |
| --- | --- |
| Automatic | Chrome or Edge (ego lite if neither is found), plus desktop apps when available |
| Browser | A Chrome, Edge or Chromium window |
| ego browser | ego lite, in a task space created by the plugin. If you take over that space, the instruction stops |
| Desktop apps | Applications, through DSH Computer Use (`cua_run_code`) |

### Permission

The `access` setting, also the "Permission" selector in the panel, has two values. A switch applies from the next instruction.

- `full` ("Full access, never ask"), the default. Browser and desktop actions run at once, including sending, deleting, submitting and paying. DSH's per-app Computer Use consent is granted automatically for that session. A desktop turn may use every tool the session has, limited only by the session's own DSH permissions. This also applies to browser instructions from `realtime_voice_run`.
- `ask` ("Confirm risky actions"). The `confirm.*` rules apply, see [Confirmation](#confirmation).

### Desktop apps

A desktop instruction is sent as a normal message to a DSH session: the one selected in the panel, or the newest. It appears in that conversation, and that session's model carries it out, so it is slower than browser control. Stopping or a new instruction cancels the turn. The session must be idle and have Computer Use enabled. macOS needs Accessibility and Screen Recording permission.

When the local fast desktop helper is available and the target is Automatic or Desktop apps, a panel instruction first takes the fast path: if the whole sentence opens or switches to one installed app, that app is opened with no model call; otherwise the front window is observed, one short model call runs, and one action is taken. Multi-step work, search and navigation hand back to the usual desktop or browser path. Messages, speech or forwards to a named person, and payments or transfers skip the fast path so the slow path can check the recipient. With `access: ask`, the fast path may only open an app.

Fast control needs Accessibility and Screen Recording for the host app that contains the plugin, usually DeepSeek Harness, under System Settings → Privacy & Security. When those permissions are missing, the panel shows a short note and an Enable fast control button. That button is the only place that asks the system for permission. Without the permission, voice and the usual desktop and browser paths keep working as before.

The model works from a screenshot of the window plus a list of its controls with positions, through a helper (`lib/ui.js`) that its programs import. For apps with a poor accessibility tree, the session's model therefore needs image input.

With `registerTools` on, Agents also get `realtime_voice_status` and `realtime_voice_run`. The latter controls the browser only.

## Interrupting and stopping

- When you start speaking, the next action waits until the sentence is recognised. An action already under way is not interrupted by this.
- A new instruction replaces the running one.
- A stop word said on its own ends the current instruction: 停, 停下, 停下来, 停止, 停一下, 快停, 别动, 住手, 取消, 算了, stop, cancel, halt, abort. It takes effect after recognition.
- The Stop button takes effect at once and also discards speech still being recognised.
- Closing the last panel stops work started from the panel after 5 seconds.

Actions already performed are not undone.

## Confirmation

This section applies to `access: ask`. With `full` nothing is confirmed.

Actions that need approval wait for you to click Confirm in the panel. They are declined after 60 seconds, or at once if no panel is open. A declined action ends the instruction. Saying 不, 取消 and similar words rejects; saying "确认" or "confirm" approves only when `confirm.byVoice` is on.

Browser, default `risky`:

- clicking an element whose name suggests sending, deleting, paying and the like, or that submits a form other than a search;
- clicking an element that cannot be inspected;
- filling a password, payment card or one-time code field;
- pressing Enter in a text field other than a search box, and some other keys and shortcuts.

Navigating, choosing from a list, scrolling and going back are not confirmed. `always` also confirms navigating, choosing and going back. After approval the element is checked again, and the action is dropped if it changed.

Desktop rules are applied to each operation a program actually performs. Default `risky`:

- clicking or dragging on an element whose name or action suggests sending, deleting, paying and the like;
- clicking a target without a name: once per instruction, or every time if the instruction itself contains a risky word;
- pressing Enter, or Delete or Backspace with a modifier;
- typing into a password field, or typing text that contains a line break;
- operations the plugin does not know.

`mutating` confirms every operation that does more than observe. `never` only turns off per-operation desktop prompts; the turn may still only use `cua_run_code`, and app consent is still asked in the voice panel.

DSH's consent for using an app also appears in the voice panel. A grant made for the session, including one made automatically under `full`, stays for that session.

A desktop turn may only use `cua_run_code`, and programs that import other modules or reach system commands are rejected. That is a text check, not a sandbox.

**Limits.** These rules use element names, form facts and the operations performed. They reduce risk but cannot recognise every dangerous action. A button with a neutral or missing name, a keyboard shortcut, a page that saves as you type, or a list that acts on selection can all have effects without a prompt. Do not leave it unattended on accounts or data you cannot afford to lose.

## Privacy

| Data | Goes to |
| --- | --- |
| Microphone audio | Pause detection runs in the page. Finished sentences are sent to the DSH host, which passes them to the recogniser: the host service (DeepSeek cloud or local, see above) or `asr.endpoint`. With speculative recognition on, the partial sentence at a 250 ms pause is uploaded too |
| Instructions and recent history | The model provider configured in DSH |
| Page URL, title, text snapshot, and labels and typed text from earlier steps | The same model provider |
| Window titles and control text seen by the fast path | The model configured for the plugin (`model.provider` / `model.model`, otherwise the DSH default model) |
| Desktop instructions and program output, such as app lists and accessibility trees | The model selected in the session that runs them; both are stored in that session's history |
| Screenshots of the operated window | The same session model; DSH stores them in its attachment storage |

Both browser backends hide the values of password, payment card (marked by `autocomplete`) and one-time-code fields in snapshots. Any other sensitive text on a page or screen is sent to the model as is. The fast path sends the current window's control text to the configured model; that text is treated as untrusted data.

After each instruction the panel shows a compact timing, for example `1.3s · 识别 0.3 · 决策 0.6 · 执行 0.2`. `VoiceState.timings` keeps the last 20 numeric records and no text.

In the default `launch` mode the browser uses its own profile at `$DSH_HOME/realtime-voice/chromium` (normally `~/.dsh/realtime-voice/chromium`), and sign-ins made there are kept. In `attach` mode it controls your running browser, with its sign-ins. ego lite is your own ego browser.

## Configuration

| Key | Default | Meaning |
| --- | --- | --- |
| `target` | `auto` | `auto`, `chromium`, `ego`, `desktop` |
| `access` | `full` | `full` never asks; `ask` applies `confirm.*` |
| `vad.silenceMs` | `500` | Pause that ends a sentence, 200–3000 |
| `vad.minSpeechMs` | `250` | Shorter sounds are ignored, 50–2000 |
| `vad.maxSegmentMs` | `30000` | Longer speech is cut, 5000–110000 |
| `vad.speechThreshold` | `0.5` | Speech probability that starts a sentence, 0.1–0.95 |
| `asr.provider` | `auto` | `auto`, `host`, `deepseek`, `mock` |
| `asr.endpoint` | `https://api.deepseek.com/v1/tools/asr` | Direct API; HTTPS, or HTTP on loopback |
| `asr.apiKeyEnv` | `DEEPSEEK_API_KEY` | Environment variable that holds the key |
| `asr.timeoutMs` | `20000` | Direct API timeout |
| `asr.mockText` | `""` | Text returned by `mock` |
| `asr.speculative` | `true` | Recognise early after a 250 ms pause. Cloud recognition is billed by duration, so a discarded early pass is billed twice |
| `model.provider`, `model.model` | `""` | Set both, or the DSH default model is used |
| `model.reasoningEffort` | `""` | Empty uses the lowest effort the model lists (`off`, else `none` / `minimal` / `low`); an unsupported value is omitted |
| `model.timeoutMs` | `45000` | Per model call |
| `model.maxTokens` | `2048` | Per model call |
| `loop.maxSteps` | `15` | Model steps per instruction, 1–60 |
| `loop.maxSnapshotChars` | `12000` | Page snapshot length sent to the model |
| `confirm.browser` | `risky` | `risky`, `always`, `never`; only with `access: ask` |
| `confirm.desktop` | `risky` | `risky`, `mutating`, `never`; only with `access: ask` |
| `confirm.byVoice` | `false` | Accept a spoken approval; only with `access: ask` |
| `confirm.timeoutMs` | `60000` | Then declined; only with `access: ask` |
| `chromium.mode` | `launch` | `launch` or `attach` |
| `chromium.endpoint` | `http://127.0.0.1:9222` | CDP address for `attach` |
| `chromium.channel` | `""` | `chrome`, `msedge`, `chromium`; empty detects |
| `chromium.executablePath` | `""` | Browser binary |
| `chromium.userDataDir` | `""` | Profile directory |
| `chromium.headless` | `false` | No window |
| `ego.command` | `""` | Path of `ego-browser`; empty searches `PATH` and `~/.local/bin` |
| `ego.timeoutMs` | `30000` | Per ego call |
| `desktop.reasoningEffort` | `low` | Reasoning effort of the desktop turn. Empty leaves the session selection alone. The default is `low`, not `off`, because this turn checks message recipients |
| `registerTools` | `true` | Offer the two Agent tools |

To override, add to `$DSH_HOME/profiles/<name>/cordis.patch.yml`:

```yaml
- id: realtime-voice
  config:
    access: ask
    vad:
      silenceMs: 1000
    confirm:
      browser: always
```

A patch replaces the whole `config` of the row; it does not merge with an earlier override. Write every non-default value you want to keep. Omitted keys take the defaults above.

## Troubleshooting

| Symptom | Check |
| --- | --- |
| No sidebar entry | The profile has the Web UI; `--dump-config` lists `realtime-voice`; DSH did not report the bundle as skipped for its version |
| Microphone denied or unavailable | Browser and system permissions; the page is on localhost or HTTPS |
| Speech recognition unavailable | Sign in to DeepSeek, prepare the local model, or set `DEEPSEEK_API_KEY` |
| "choose a default model in DSH" | Select a default model, or set `model.provider` and `model.model` |
| Browser not found | Install Chrome or Edge, or set `chromium.executablePath` |
| ego not detected | Set `ego.command` |
| Each step takes many seconds | Mostly model latency. For the browser, set `model.provider` and `model.model` to a fast one that supports tool calls, with a low `model.reasoningEffort`. For desktop apps, the turn uses `desktop.reasoningEffort` (`low` by default); empty keeps the session's current effort |
| Desktop unavailable | macOS or Windows; an open, idle session with Computer Use on |
| Actions wait while nobody speaks | Background noise is being heard as speech; raise `vad.speechThreshold` |
| Sentences cut in two | Move the pause slider up |

## Tested

On macOS with DSH 0.3.0-rc.5, Calculator, TextEdit and WeChat were operated with a real model. Windows is untested.

## Development

```sh
pnpm install
pnpm typecheck
pnpm build
pnpm test
pnpm pack-check   # packs to a temporary directory and checks the contents
pnpm check        # all of the above
```

## Credits

[vad-web](https://github.com/ricky0123/vad), [Silero VAD](https://github.com/snakers4/silero-vad), [ONNX Runtime](https://github.com/microsoft/onnxruntime), [Playwright](https://github.com/microsoft/playwright), [ego lite](https://github.com/citrolabs/ego-lite) and [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness). Licences of redistributed code are in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).

The approach to desktop control was informed by MiniSkydive (MiG-NJU, Apache-2.0), BlueSki (gvbytes, MIT) and SkydiveKit (weishuyue, MIT). No code was copied from them.

MIT licensed, see [LICENSE](LICENSE).
