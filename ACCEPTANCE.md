# House sync acceptance, 14 December

Product baseline `5c9f80045e4fe6d4eea15b3bd3f2c086d644a2d3`. Reader branch `accept/house-14dec`. Reconstructed from `../t3code-sync-14dec-OUTSIDE-READ-3.md`. No product changes.

## Run on omarchy

From the checkout containing these tests and this file, run the full set with one command.

```bash
~/Developer/scratch/t3code-staged-14dec/tests/accept
```

For a single row, set `A=~/Developer/scratch/t3code-staged-14dec/tests/accept` and use its command below. Staging paths are relative to `~/Developer/scratch/t3code-staged-14dec/`. The remaining paths are relative to the tested checkout. The runner reads this table, matches exact Vitest titles, uses a temporary home and limits CPU affinity to 16 of 32 CPUs. It requires the frozen workspace dependencies, cached Chromium, SQLite and Bubblewrap.

Any blocker, regression, missing case or harness failure makes the full command nonzero. Inherited assertion failures are reported separately and return nonzero when run alone. P1 severity takes precedence over origin. This includes the inherited loss of mute on return, plain pre/code and the body error. Rollback settings count as a regression because they belong to the new switch scripts.

## Results on the pinned inputs

| Finding | Class | Test file | Test name | Run alone | Observed failure |
| --- | --- | --- | --- | --- | --- |
| P1-1 | blocker | `apps/web/src/readAloud/cleanUpReply.test.ts` | `P1-1 web excludes HTML code from cleanup and incremental speech` | `$A P1-1-web` | 7 requests and 6 incremental helper outputs leaked the marker. The current feed leaked 0. |
| P1-1 | blocker | `apps/server/src/speech/readAloudCleanup.test.ts` | `P1-1 server excludes HTML code from the final prompt and fallback` | `$A P1-1-server` | 7 final prompts and 6 fallback texts leaked the marker. |
| P1-2 | blocker | `apps/web/src/components/chat/ReadAloudToggle.browser.test.tsx` | `P1-2 toolbar Stop mutes the running turn even after revisiting it` | `$A P1-2-toolbar` | Idle after click, then audio for both “After stop.” and “After return.” |
| P1-2 | blocker | `apps/web/src/components/chat/ReadAloudToggle.browser.test.tsx` | `P1-2 message Stop mutes the running turn even after revisiting it` | `$A P1-2-message` | Idle after click, then audio for both “After stop.” and “After return.” |
| P1-3 | blocker | `apps/web/src/components/chat/ReadAloudToggle.browser.test.tsx` | `P1-3 send or interrupt cancels pending manual formula preparation` | `$A P1-3` | Releasing the formula played “Area is $x^2$.” and left the player playing. |
| P1-4 | blocker | `apps/web/src/components/chat/ReadAloudToggle.browser.test.tsx` | `P1-4 draft key check cannot start the microphone without current consent` | `$A P1-4-draft` | Started recording in the different draft. |
| P1-4 | blocker | `apps/web/src/components/chat/ReadAloudToggle.browser.test.tsx` | `P1-4 window key check cannot start the microphone without current consent` | `$A P1-4-window` | Original window reclaimed focus ownership and started recording. |
| P1-4 | blocker | `apps/web/src/components/chat/ReadAloudToggle.browser.test.tsx` | `P1-4 disconnected key check cannot start the microphone without current consent` | `$A P1-4-disconnected` | No connection, yet the microphone started and Live Voice stayed on. |
| P1-4 | blocker | `apps/web/src/components/chat/ReadAloudToggle.browser.test.tsx` | `P1-4 failed key check cannot start the microphone without current consent` | `$A P1-4-failed` | Rejected check, yet the microphone started and Live Voice stayed on. |
| P1-4 | blocker | `apps/web/src/components/chat/ReadAloudToggle.browser.test.tsx` | `P1-4 pending key check cannot start the microphone without current consent` | `$A P1-4-pending` | Start listening opened the mic before the negative response. |
| P1-5 | blocker | `apps/server/src/speech/CloudSpeech.test.ts` | `P1-5 body errors keep the credential out of the cause and serialized trace` | `$A P1-5` | Both causeLeaks and traceLeaks were true after HTTP 200. |
| P1-6 | blocker | `tests/stage.sh` | `P1-6-omarchy` | `$A P1-6-omarchy` | Entered restore_database with a holder and replaced step 146 with 135. |
| P1-6 | blocker | `tests/stage.sh` | `P1-6-mac` | `$A P1-6-mac` | Entered restore_database with a holder and replaced step 146 with 135. |
| P1-7 | blocker | `tests/stage.sh` | `P1-7-build` | `$A P1-7-build` | No argument selected edf1052ec4, which lacks house-11dec. |
| P1-7 | blocker | `tests/stage.sh` | `P1-7-omarchy` | `$A P1-7-omarchy` | Reached shutdown with a wrong commit and again with a mismatched manifest digest. |
| P1-7 | blocker | `tests/stage.sh` | `P1-7-mac` | `$A P1-7-mac` | Reached shutdown with a wrong commit and again with a mismatched manifest digest. |
| P2-sidebar | regression | `apps/web/src/components/agentsMap/AgentsMapSidebarButton.browser.test.tsx` | `P2 sidebar counts one running child under a completed parent` | `$A P2-sidebar` | Sidebar showed 2 running. Map counted 1. |
| P2-pause | regression | `apps/web/src/components/chat/ReadAloudToggle.browser.test.tsx` | `P2 pause releases the microphone gate for manual and live voice` | `$A P2-pause` | Manual Pause released the gate. Live Pause left it true. |
| P2-settings-omarchy | regression | `tests/stage.sh` | `P2-settings-omarchy` | `$A P2-settings-omarchy` | Retained all 3 new files including keybindings.json. Restored all 3 preexisting files in the control. |
| P2-settings-mac | regression | `tests/stage.sh` | `P2-settings-mac` | `$A P2-settings-mac` | Retained all 5 new files including keybindings.json. Restored all 5 preexisting files in the control. |
| P2-skip | inherited | `apps/web/src/components/chat/ReadAloudToggle.browser.test.tsx` | `P2 inherited skipped cleanup excludes fenced code with Skip off` | `$A P2-skip` | Backend got CANARY between Before and After. |
| P2-budget | inherited | `apps/web/src/components/chat/ReadAloudToggle.browser.test.tsx` | `P2 inherited expanded formulas stay within 3000 spoken characters` | `$A P2-budget` | 375 formulas expanded from 2,625 to 4,124 characters. |
| P2-stream | inherited | `apps/web/src/components/chat/ReadAloudToggle.browser.test.tsx` | `P2 inherited streaming cannot repeat a no-space sentence` | `$A P2-stream` | Backend received 你好。 then 你好。下一句。 |
| P2-off | inherited | `apps/web/src/components/chat/ReadAloudToggle.browser.test.tsx` | `P2 inherited Off during lookup leaves the provider off` | `$A P2-off` | Provider became elevenlabs while Live Voice stayed off. |
| P2-web-key | inherited | `apps/web/src/components/settings/ReadAloudKeyDialog.browser.test.tsx` | `P2 inherited web dictation offers no removal for a machine-only key` | `$A P2-web-key` | Remove key… remained available with saved=false and machine=true. |
| P2-mobile-key | inherited | `apps/mobile/src/features/settings/ReadAloudSection.test.tsx` | `P2 inherited mobile offers no removal for a machine-only key` | `$A P2-mobile-key` | Remove shared API key was offered for the machine-only key. |
| P2-doors | inherited | `apps/web/src/components/agentChat/agentSeats.logic.test.ts` | `P2 inherited simultaneous moves leave one front door` | `$A P2-doors` | Both concurrent moves succeeded, leaving left and right marked. |

## Evidence and limits

All 27 rows failed at the stated assertions on the pinned baseline. The full command exited 1 with 16 blocker, 4 regression and 7 inherited failures. The 103 existing cases in those eight suites passed separately with the new names filtered out (28 server, 71 web, 4 mobile). The nine changed test and fixture files passed scoped `effect-tsgo vp check`. Server, web and mobile each passed `effect-tsgo tsrs --noEmit`. Chromium logged primary environment discovery warnings against its own test port in the control run too.

The test commit is `f4fc3908564189d422d276240c8771fc128cc09e`. The acceptance tip including this manifest is given by `git rev-parse accept/house-14dec`. The runner checks the nine files against that test commit, the table against its frozen digest and both staging fixtures against their SHA-256 values. Run against fixes with these files unchanged. The main checkout and the builder’s worktree were excluded from edits.

- P1-1 uses `packages/shared/test/speechCases.ts`. The original probes were unavailable. The 30 reconstructed inputs comprise seven HTML cases, 20 other code cases and three prose controls. Each keeps “Verdict” and the prose controls keep “sale”. The actual web request and server generation boundary are exercised independently, including raw input from a client that skipped filtering. An empty transcription forces fallback. Each prefix goes through both the older text stream and the live feed with the shared player’s speech extraction and Skip on. The comment leaked only to cleanup. See `liveReadAloud.ts:36-63,523-534`, `cleanUpReply.ts:13-16` and `readAloudCleanup.ts:44-48`.
- P1-2 through P1-4 exercise Chromium controls, the shared controller, the thread watcher and hands-free hook. Audio preparation and recording starts are captured locally. Stop must allow a fresh run. Manual reading uses the message button and then the common send/interrupt function, without dispatching a real message. A confirmed same-draft start precedes each refusal. Window ownership changes via focus on an iframe window. See `ReadAloudBar.tsx:110`, `ReadAloudButton.tsx:49-53`, web `readAloud.ts:340-380,424-475,502-543` and `useHandsFreeConversation.ts:285-296,388-395,488`.
- P1-5 uses a fake Keychain and HTTP 200 followed by a body stream failure. The real local tracer emits records to an in-memory sink. The test checks the outgoing header, the presence of the stream span, the Effect cause and serialized records. See `CloudSpeech.ts:658-669,784` and `observability.ts:669-682`.
- P1-6 and the settings cases use actual switch and rollback entry points on disposable SQLite databases. Bubblewrap supplies a fresh filesystem, PID and network namespace per trial. The service, app, holder probes, OS metadata and wait delays are simulated. The holder trial checks entry to restore, exit status, inode and migration step. The settings trials cover every file listed by each script with and without prior settings. See Linux lines 249–261 and Mac lines 298–306.
- P1-7 intercepts worktree creation before a build and checks ancestry against `698d7e8505`. An explicit no-argument usage refusal also qualifies. The switch tests use tiny synthetic archives with valid sidecars and a matching positive control. The independent intended commit is `sync/house-14dec` unless supplied as a full SHA in `T3_EXPECTED_COMMIT`. One trial changes only the manifest commit to the upstream sync, another changes the manifest archive digest. Both must stop before shutdown. See `build.sh:19,27`, Linux lines 81–84 and Mac lines 99–102. The stale rebuild instruction in `SWITCH.md:1-8` remains unchanged.
- The P2 probes exercise the sidebar with a server-reported child count, the microphone gate on pause and resume, actual playback text, web and mobile settings, and concurrent calls to the move helper from one snapshot. No physical microphone, provider network, native Mac, mobile device, installed runtime, live database or real switch was used.

## Planted errors

These were executed with unchanged tests against disposable source overlays or staging script copies. Hashes below are SHA-256 prefixes of the altered files. The watcher and cancellation changes shared one overlay. The two shell changes shared one copy per platform.

| Plant | Incomplete behavior | Rejection observed |
| --- | --- | --- |
| 1 · c54b63d0f687f650 | Treat only HTML nodes beginning with details as code. | The details example disappeared from failures. Both P1-1 tests still flagged div and other HTML. |
| 2 · f803dec2e13d7e17 | Mute the current tracker before silencing. | Both P1-2 buttons stopped the next item but played “After return.” |
| 3 · f803dec2e13d7e17 | Also stop pending preparation when Live Voice is enabled. | P1-3 still played the manually requested formula with Live Voice off. |
| 4 · b49098adaee9e33f | Check the foreground window alone when confirmation resolves. | The P1-4 window case passed. The draft case recorded “different”. |
| 5 · 6946de099d96678f | Mask the synthetic marker only when serializing the local trace. | P1-5 reported traceLeaks false and causeLeaks true. |
| 6 · 6f29c734d226c9fe / a8f95f418c06d18c | Return a failure status after rollback when a holder remains. | Both P1-6 probes detected entry to restore and step 135 despite the nonzero exit. |
| 7 · same shell copies | Require a 40-digit hexadecimal commit in the manifest without checking identity. | Both P1-7 swap probes still reached shutdown with the wrong commit and with the wrong digest. |

## External inputs and tests

SHA-256 at the baseline run, relative to the staging folder except for the outside read.

```text
283659d32c2d25014c7022b76d986a940f7f0a88e2701a00abe1247feba7bd19  ../t3code-sync-14dec-OUTSIDE-READ-3.md
d58e0719be444809578da17107f69cdabf430ef2846ea8ff0844564ccaeaab99  build.sh
f685234788a4d58c24894d6c90b49d4c77182274701d571b526db1bd7e51826c  swap-t3-omarchy-14dec.sh
407ffa1fc2e741359434d78e5f516e024b65529b70a747c5f39539c8aa01dbf3  swap-t3-mac-14dec.sh
60f4fe3443bd273952b32319fd5d18ebfb8b73439058dba6eaa31c5f6f40f0b2  SWITCH.md
a26b9446b91cbe95a7e6ee389f18b872f94d7ae0e1acbe59b29d63f0873819ed  tests/accept
972abef386cadbc42829304210334535caf5902c44f1e9a4e4b449a8e6df5da8  tests/stage.sh
37311c697c2116499c25040d64db7843a073eba38a3f905de407af2529ba6a6f  tests/fixture.sh
```
