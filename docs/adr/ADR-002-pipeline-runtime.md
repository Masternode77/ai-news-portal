# ADR-002 — 파이프라인 런타임

- 상태: Proposed (Josh 사전 결정 2026-10-18: GitHub Actions + API 키)
- 날짜: 2026-10-18
- 관련: ADR-005(발행 경로), ADR-007(관측·비용), 브리프 P1·P5·P7·R1·R4·R7

## Context

Phase 0 실측(`docs/diagnosis/01-pipeline-map.md`, `02-funnel.md`):

- 생성은 Josh Mac의 Codex 스케줄 태스크에서만 돈다. 러너는 CI·Vercel·production 환경에서 실행을 거부하고(`scripts/run-subscription-news.mjs:111-113`), 구독 CLI는 토큰을 보고하지 않으며(`scripts/lib/openrouter.mjs:117`), 런 데드라인 90분(`:14`), 컬럼 단계 타임아웃은 구독 모드 2시간(`scripts/pipeline.mjs:380`)이다.
- Mac은 단일 장애점이다. 2026-10-11 이후 성공 런이 없고(GitHub 이슈 #29), 원인 중 하나는 Mac 로컬 git 손상이다(PR #55).
- 2026-10-06 이전에는 GitHub Actions 스케줄이 생성을 담당했고 68커밋이 남아 있다. 당시 런은 20~34분(`docs/diagnosis/logs/github-evidence.md`), 비용은 OpenRouter 경유였다.
- 실패 런은 원장에 남지 않는다(`scripts/pipeline.mjs:445` abort-before-write). 어떤 런타임을 고르든 ADR-007의 선기록 원장이 함께 가야 한다.

요구사항: R1(8h 주기 소싱), R4(파이프라인 장애가 서빙을 멈추지 않음), R7(네트워크 없는 재현), P5(fail-safe), 런당 비용 상한 USD 2(Josh 가정값).

## Options

### A. GitHub Actions 스케줄 + Node CLI + API 키 (결정)

- `schedule: cron` 8시간 주기 + `workflow_dispatch`(`--dry-run`, `--stage` 입력). 시크릿은 Actions secrets(`ANTHROPIC_API_KEY`, `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`, `TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID`, 선택 `OPENAI_API_KEY`, `VERCEL_REVALIDATE_TOKEN`).
- 장점: 기존 10개 워크플로와 같은 운영 표면, 잡 타임아웃이 넉넉(기본 6h, `timeout-minutes`로 45분 고정), 로그가 GitHub에 남음, Mac 의존 제거, CI와 동일 컨테이너로 재현성.
- 단점: cron 지연(부하 시 수 분~수십 분), **60일간 레포 활동이 없으면 스케줄이 자동 비활성**(공개 문서: `docs.github.com/.../events-that-trigger-workflows#schedule` — 세션에서 직접 열람 불가, 확인 필요), 기본 브랜치에서만 스케줄 실행, API 과금 발생.
- 비용(ADR-007 표 참조): 사이클당 USD 0.4~0.6(브리프 1~2건), 에세이 포함 일 USD 1.0~1.4. 상한 USD 2 이내.

### B. Vercel Cron + Vercel Functions

- `vercel.json` `crons` + 함수 엔드포인트, `CRON_SECRET` 인증(Vercel 문서 `cron-jobs/manage-cron-jobs`).
- 장점: 운영 표면 최소, 사이트와 같은 배포 단위.
- 단점: 함수 실행 시간 한도가 플랜별로 다르고(`vercel.json` `functions.maxDuration` 설정, 문서 예시 최대 1800s — 플랜별 상한은 확인 필요) 1~2기사 + 에세이 + 이미지 생성이 한 함수 안에 들어가지 않을 수 있어 단계 분할·큐가 필요. 사이트 배포가 파이프라인 배포와 결합되어 P1 정신에 어긋남. 로그 보존이 짧음(Phase 0에서 Vercel 로그 접근 자체가 403이었음).

### C. Supabase pg_cron + Edge Functions

- 장점: 데이터와 같은 곳에서 실행, 스케줄 신뢰성.
- 단점: Edge Function 실행 시간·메모리 한도로 LLM 다단계 생성에 부적합, Deno 런타임으로 기존 Node 로직 재작성 비용 상승, 관측 분산.

### D. Mac 구독 CLI 유지 + 클라우드 폴백

- 장점: 변동비 0.
- 단점: 단일 장애점 유지, 토큰·비용 미보고(P7 위반), 러너가 CI 실행을 거부하도록 설계돼 폴백 경로가 사실상 두 번째 파이프라인이 됨. Phase 0의 현재 outage가 이 모델의 실패 사례.

### E. 소형 상시 워커(VPS/Fly/Railway)

- 장점: 타임아웃 제약 없음, 장기 작업 가능.
- 단점: 새 서비스·운영 비용·보안 표면 추가(P8 위반), 브리프 §5.6 사전 승인 항목.

## Decision

**A. GitHub Actions 스케줄 + Node CLI + API 키.** Josh가 2026-10-18에 선택했고 Phase 0 실측과도 맞는다.

설계 요점:

| 항목 | 값 |
|---|---|
| 워크플로 | `.github/workflows/pipeline.yml` (신규, Phase 2) — `on.schedule` + `on.workflow_dispatch`(inputs: `dry_run`, `stage`, `fixture`) |
| 주기 | `45 15,23,7 * * *` UTC = 00:45 / 08:45 / 16:45 KST (현행 Mac 슬롯 유지, `config/pipeline.yaml`의 `schedule.cron`과 동일 값을 문서화). **2026-11-21 개정(Josh B안)**: 2026-11-16~21 매일 schedule 런이 2개만 생성돼(03~05 UTC 1개 + 오후 1개, cancelled 런도 없음) 07:45 UTC 슬롯을 `45 15,23 * * *` + `13 8 * * *` UTC = 00:45 / 08:45 / **17:13** KST로 옮겼다. **정정(2026-11-22)**: "07:45 슬롯이 런을 만들지 않았다"는 판단은 틀렸다 — 11-21 오후 런(15:37 UTC)은 15:45 전에 생성돼 07:45 슬롯이 7 h 52 m 늦게 돈 것이고, 그날 빠진 것은 15:45 슬롯이다. 11-16~20의 오후 런(16:22~17:27 UTC)은 시각만으로 어느 슬롯인지 가릴 수 없다. 11-06~15에는 07:45 런이 14:21~15:41 UTC에 들어온 날만 하루 3런이었다 — 07:45 런이 15:45 무렵까지 밀리면 두 슬롯 중 하나만 남는다(가설, 미확정). 그렇다면 08:13 이동은 효과가 없을 수 있다. `pipeline.yml`의 Step summary가 `github.event.schedule`을 남겨 런마다 어느 항목이 띄웠는지 기록한다. `schedule.cron`은 목록을 받고 `packages/shared/test/config.test.ts`가 워크플로 항목과 같은지 검사한다. **2026-11-25 개정(Josh 승인)**: 슬롯마다 항목 하나 — `45 15 * * *` · `45 23 * * *` · `13 8 * * *` UTC(시각 불변). 근거(`schedule entry` 기록, 11-22~25): 11-22는 08:13 이벤트가 아직 대기 중(16:13Z 실행)인데도 15:45 항목이 자기 런(21:15Z)을 만들었고 23:45 런(11-23 03:59Z)도 따로 생겨 3런. 11-23은 `13 8`(20:06Z) 외에 `45 15,23` 항목이 두 슬롯에 런 하나(11-24 02:35Z)만 만들었다 — 늦은 이벤트가 **같은 항목 안에서만** 합쳐지는 것으로 보인다(추론, GitHub 문서 근거 없음). 11-24도 `13 8`(19:28Z, 11 h 15 m 지연) 뒤 `45 15,23`은 11-25 00:06Z 런 하나(03:35Z 기준). 항목을 나눠도 슬롯이 빠지면 A안(예약 작업의 보충 dispatch)을 다시 검토한다. **결과(2026-11-28 기록, PR #116 머지 `cba2cbbf` 2026-11-25 20:31Z 뒤)**: 슬롯마다 런이 생긴다(슬롯 날짜 기준) — 11-25 23:45 → 11-26 05:27Z(분리 뒤 첫 런), 11-26 08:13 → 18:22Z · 15:45 → 11-27 00:01Z · 23:45 → 11-27 05:20Z, 11-27 08:13 → 18:08Z · 15:45 → 23:44Z · 23:45 → 11-28 04:56Z, 11-28 08:13 → 16:49Z(15:45·23:45는 기록 시점 대기). 11-26·11-27 두 날 모두 세 슬롯이 각자 런을 만들었다. 항목 분리 전 11-16~25에 하루 3런은 11-22 하루뿐이었다. 지연은 그대로다(`45 23` 5 h 12 m~5 h 42 m, `45 15` 7 h 59 m~8 h 16 m, `13 8` 8 h 36 m~10 h 09 m) — 분리는 누락을 없앴을 뿐 시작 시각을 당기지 않는다. 전환 때 머지 전부터 대기하던 11-25 15:45 이벤트 1건은 런을 만들지 않았다(옛 `45 15,23` 항목과 함께 사라진 것으로 추정). 결론: 같은 항목 안 병합 가설과 맞고, 분리로 해결로 본다. A안은 보류 — 하루 3런이 다시 깨지면 재검토. **2026-12-08 개정(Josh "A안 승인")**: 네 번째 항목 `37 4 * * *` UTC(13:37 KST). 근거(`schedule entry` 기록, 11-25~12-08 schedule 런 37건): 항목 분리 뒤 런은 슬롯마다 생기지만 시작이 모두 수 시간 늦다 — `45 23` 13건 중앙값 5.6 h(4.2~22.6 h), `45 15` 11건 7.0 h(1.8~21.5 h), `13 8` 12건 9.9 h(2.0~21.5 h). 그래서 런이 05 · 17 · 23 UTC 무렵에 몰리고 05 UTC 런 뒤 ~12 h 공백이 생긴다. 12-07에는 그 공백이 17 h(04:35Z → 21:48Z)로 벌어져 21:48Z 런이 풀 상한(360)에 닿았다. **정정**: 12-07 보고의 "08:13 슬롯 사흘 연속 건너뜀"은 틀렸다 — 12-05·06·07의 `13 8` 런은 17:07Z·17:01Z·21:48Z에 늦게 돌았고, 12-08 08:34Z 런은 `45 23`(8 h 49 m 지연)이다. 분 단위 이동(:00·:30 회피)은 수 시간 지연에 근거가 없어 기존 세 항목은 그대로 두고, 공백을 메우도록 항목 하나를 더했다(관측 지연 5~9 h이면 09:40~13:40 UTC 도착 기대 — 추정). `slot_hours`는 8 그대로(ops `stale` 12 h): 실제 간격이 아직 불규칙해 6으로 줄이면 경보만 늘어난다. 비용은 런당 USD 0.07~0.26(최근 실측), 칼럼은 KST 하루 한도(1편)라 늘지 않는다. 4번째 항목도 지연·누락이 계속되면 예약 작업의 보충 dispatch(옛 A안)를 다시 검토한다 |
| 동시성 | `concurrency: { group: cc-pipeline, cancel-in-progress: false }` — 겹치면 대기 |
| 타임아웃 | `timeout-minutes: 45` (Phase 0 Actions 시절 20~34분 실측 + 여유) |
| 러너 | `ubuntu-latest`, Node 22.22.0(`.nvmrc`), `npm ci` |
| 실행 | `node packages/pipeline/bin/pipeline.mjs run --config config/pipeline.yaml` |
| 시크릿 | 위 목록. 값은 Actions secrets에만, 코드·로그에 이름만 |
| 출력 | Supabase 쓰기(ADR-003), Telegram 요약(ADR-007), 아티팩트로 런 로그 JSON 업로드(90일) |
| 비용 가드 | ADR-007 — 런 시작 시 예산 레코드, 호출마다 누적, 상한 초과 시 생성 단계 중단 |
| 60일 비활성 방지 | `infrastructure-data.yml`이 6시간마다 `main`에 커밋하고 있어 현재는 해당 없음. 그 레인이 사라지면 월 1회 `workflow_dispatch`로 갱신하거나 keep-alive 커밋을 둔다(런북 항목) |
| CI 분리 | 테스트·빌드는 기존 `update-news.yml`(검증)에 남기고, 파이프라인 워크플로는 테스트·빌드를 돌리지 않는다(P1: 발행이 빌드 성공에 의존하지 않음) |

LLM 공급자 가정: Anthropic API 직접 호출(`@anthropic-ai/sdk` 0.135), 생성은 `claude-opus-5-5`, 큐레이션·분류 보조는 `claude-haiku-5-5`. OpenRouter 경유는 Josh가 선호하면 LlmAdapter 교체로 대응(ADR-007 비용표는 Anthropic 단가 기준). 이미지 공급자는 ADR-007·3f에서 결정하되 기본은 플레이스홀더 우선.

## Consequences

- (+) Mac 의존 제거, 실패 런도 GitHub 로그·원장에 남음, dry-run을 누구나 실행 가능, CI 컨테이너와 동일해 R7 충족.
- (+) 비용이 측정 가능해져 ADR-007의 상한 가드가 실효성을 가짐.
- (−) API 과금 시작. 월 추정: 3런/일 × USD 0.5 + 에세이 1/일 × USD 0.6 ≈ USD 60~70/월(이미지 제외). Josh가 상한을 조정할 수 있다.
- (−) cron 지연은 분 단위로 발생할 수 있다. 런 시작 시각을 원장에 기록하고 슬롯 키는 "예정 시각"으로 계산한다(현행 `kstSlot`의 실시간 계산을 재사용하지 않음).
- (−) 스케줄 자동 비활성 리스크는 런북으로 관리한다.
- 보안: 시크릿은 Actions에만 존재. 포크 PR에서는 시크릿이 주입되지 않으므로 `pull_request` 트리거를 파이프라인 워크플로에 두지 않는다.

## Rejected alternatives & why

- **B Vercel Cron**: 함수 시간 한도와 배포 결합. 발행이 사이트 배포 단위에 묶이면 P1 위반.
- **C Supabase Edge**: 런타임 재작성 비용과 실행 한도.
- **D Mac 유지**: 현재 outage의 원인이자 P7 위반.
- **E 상시 워커**: 신규 서비스 추가는 R1~R8 중 무엇도 불가능하게 만들지 않으므로 P8에 따라 기각.

## 확인 필요 (Phase 2 착수 전)

1. GitHub Actions 스케줄 비활성 규칙(60일)과 cron 최소 간격의 현재 문구 — 공개 문서 링크로 확인.
2. Anthropic API 키 발급·조직 설정(Josh).
3. 이미지 공급자 선택(ADR-007 §비용).
