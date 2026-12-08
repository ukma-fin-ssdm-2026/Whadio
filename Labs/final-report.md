# Final Project Report

**Deadline snapshot: 8 December 2026.** Whadio records Google Meet calls, transcribes Ukrainian and mixed Ukrainian-English speech with speaker separation, and generates meeting notes. This report summarises the delivered scope and the evidence for it. The README describes the project layout and full setup instructions.

## Delivered scope

The project implements the main scenarios in the [system requirements](../docs/requirements/requirements.md) and [user stories](../docs/requirements/user-stories.md):

- account registration and sign-in, workspaces, roles, folders, and access controls;
- Google Meet recording through the Chrome extension and audio-file uploads;
- background transcription, speaker labels, transcript editing, glossary terms, and generated notes;
- note presets and folder-scoped meeting context;
- meeting lists and filters, sharing, exports, and MCP integration;
- retention, audit, email notifications, and administrator tools;
- a web application, HTTP API, worker runtimes, local Docker Compose deployment, and a public instance.

The [requirements traceability matrix](../docs/requirements/rtm.md) maps requirements to their checks. The specification also records work deliberately left out of this release, including real-time transcription, native mobile and desktop apps, content search, user-authored prompts, and support for meeting platforms other than Google Meet. Interrupted recordings are not automatically finalised; this limitation and its fallback are documented in the [requirements](../docs/requirements/requirements.md) and issue [#292](https://github.com/ukma-fin-ssdm-2026/Whadio/issues/292).

## Run and demo

Follow the README's [local development setup](../README.md#development) for the complete prerequisites and configuration. In brief:

```bash
uv sync --extra asr --extra cpu
uv run task setup
cp .env.example .env
uv run task infra:up
uv run task db:upgrade
uv run whadio dev-user --email person@example.com
```

Then start the API with `uv run task dev` and the web app with `npm --prefix frontend run dev`. Sign in at <http://localhost:5173> with the local account. `dev-user` prompts for a password; the project does not provide shared demo credentials. To transcribe recordings, configure the model credentials and start the workers as described in the README. The public instance is [app.whadio.com](https://app.whadio.com); see the [operations guide](../docs/operations/public-instance.md) for its configuration and data flow.

## Quality and release evidence

- [CI runs on `main`](https://github.com/ukma-fin-ssdm-2026/Whadio/actions/workflows/ci.yml?query=branch%3Amain) provide the latest run status, test summaries, and the `test-reports` coverage artifact (retained for 14 days). The [testing report](../docs/testing/testing.md) records application coverage improving from 85% to 88%; CI enforces an 85% combined line and branch threshold on the full backend suite.
- The [SonarQube Cloud refactoring report](../docs/refactoring/sonarcloud-report.md) records Code Smells decreasing from 1 to 0, technical debt from 20 minutes to 0, and the Reliability Rating improving from E (4 bugs) to A (0 bugs). Security Rating improved from E (4 vulnerabilities) to B (2); the report explains the remaining findings.
- Releases follow SemVer and are recorded in the [CHANGELOG](../CHANGELOG.md). Release PR [#494](https://github.com/ukma-fin-ssdm-2026/Whadio/pull/494) has been merged and prepared version 0.32.0, including the changes in [#464](https://github.com/ukma-fin-ssdm-2026/Whadio/pull/464) and [#465](https://github.com/ukma-fin-ssdm-2026/Whadio/pull/465). The preceding published release was [v0.30.0](https://github.com/ukma-fin-ssdm-2026/Whadio/releases/tag/v0.30.0).
- The [reliability report](../docs/reliability/reliability-report.md) documents failure handling, deadlines, retries, fault injection, and CI coverage. [DORA and CI metrics](../docs/ci-cd/dora-summary.md) describe delivery performance.

## Completed pull requests

The GPU-host and worker failover work was completed and merged in [#475](https://github.com/ukma-fin-ssdm-2026/Whadio/pull/475), [#476](https://github.com/ukma-fin-ssdm-2026/Whadio/pull/476), [#477](https://github.com/ukma-fin-ssdm-2026/Whadio/pull/477), [#478](https://github.com/ukma-fin-ssdm-2026/Whadio/pull/478), and [#480](https://github.com/ukma-fin-ssdm-2026/Whadio/pull/480). Together these changes add prioritized worker consumption, standby failover, worker guards, a restricted SSH bridge, and GPU-host setup and operating instructions. The public-instance registration-mode documentation in [#492](https://github.com/ukma-fin-ssdm-2026/Whadio/pull/492) and the release PR [#494](https://github.com/ukma-fin-ssdm-2026/Whadio/pull/494) were also merged. The [pull request list](https://github.com/ukma-fin-ssdm-2026/Whadio/pulls) contains the review and check history.

## Known limitations and next steps

The reference service runs on a single main host and has no uptime guarantee. Recognition quality depends on the input audio and the selected models; model tests require separately downloaded weights. The public instance uses Anthropic for note generation, so transcripts and their meeting context are sent to that provider; this is described in the README and [threat model](../docs/architecture/threat-model.md). If a recording is interrupted before upload completes, recovery is not automatic; the extension's local fallback can be uploaded manually. Further work should address interrupted-capture recovery and continue reviewing the open risks in the [threat model](../docs/architecture/threat-model.md) and [reliability report](../docs/reliability/reliability-report.md).

## Contributions

- **Andrii Shalaiev (@Hukyl)** — CI, architecture, backend, requirements, and reliability; worker failover and guards: [#476](https://github.com/ukma-fin-ssdm-2026/Whadio/pull/476), [#478](https://github.com/ukma-fin-ssdm-2026/Whadio/pull/478).
- **Denys Zabiiaka (@SquidBow)** — Chrome extension, requirements traceability, API, and security; meeting shares, date filtering, and sign-in rate limits: [#368](https://github.com/ukma-fin-ssdm-2026/Whadio/pull/368), [#431](https://github.com/ukma-fin-ssdm-2026/Whadio/pull/431), [#483](https://github.com/ukma-fin-ssdm-2026/Whadio/pull/483).
- **Valeriia Missirova (@v-missirova)** — documentation, integration, testing, and quality; database connection stability, password recovery, and extension packaging security: [#419](https://github.com/ukma-fin-ssdm-2026/Whadio/pull/419), [#428](https://github.com/ukma-fin-ssdm-2026/Whadio/pull/428), [#458](https://github.com/ukma-fin-ssdm-2026/Whadio/pull/458).
- **Zlata Tsepkalo (@t-zlata)** — repository maintenance, quality, data and threat models, API documentation, and test strategy; workspace navigation, unnamed-speaker indicators, and upload progress: [#459](https://github.com/ukma-fin-ssdm-2026/Whadio/pull/459), [#464](https://github.com/ukma-fin-ssdm-2026/Whadio/pull/464), [#465](https://github.com/ukma-fin-ssdm-2026/Whadio/pull/465).

## AI usage

OpenAI Codex assisted with drafting and editing this report. The team reviewed the scope and evidence against the repository documents and pull requests.
