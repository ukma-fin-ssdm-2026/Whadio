# High-Level Design

The architectural overview of Whadio: the chosen style, the components and their interfaces, the
main flow and the deployment. It builds on the [requirements](../requirements/requirements.md) and
is traced back to them in [traceability-matrix.md](traceability-matrix.md). The data behind the
components is described in [data-model.md](data-model.md), and the key decisions in the ADRs
under [decisions/](decisions/). Diagram sources live in [uml/](uml/).

## 1. Architectural drivers

The requirements that shape the architecture most, and what each one forces.

| Driver | Source | Consequence |
|---|---|---|
| A failure of transcription or note generation must not make the whole service unavailable. | NFR-015 | Machine-learning work runs in separate processes that the backend reaches only through a message broker. |
| Meetings already received stay stored while processing is unavailable. | NFR-014 | Durable queues and object storage live on the always-on main host; a job waits until a worker takes it. |
| A one-hour recording is transcribed within 15 minutes in 90% of runs. | NFR-002 | Speaker diarization, the slowest stage on a CPU, runs on the GPU host's GPU; the GPU host stays on in the reference deployment. On a CPU alone, transcription takes about 0.7 of the recording's length, so a host without a GPU misses the target. With diarization on the GPU, three one-hour runs took 425–437 s ([TC-NFR-03 results](../validation/test-plan.md#results)). |
| The open-source build can be installed outside the team's hosting, given stated resources. | NFR-016, NFR-017 | One container image and Docker Compose profiles; the same system runs on one machine or two. |
| Without a configured provider, no request leaves the system; provider keys are the Owner's alone. | FR-021, FR-022, NFR-013 | The built-in language model runs inside the deployment. Only the notes worker calls an external provider, and only with the Owner's key. |
| Meeting content reaches only those with access, on every path. | NFR-007, NFR-009, FR-037, FR-044 | One Access Policy module sits on every read path. Workers receive only data the backend has already authorised. |
| Every change an account makes to a meeting's content or access stays attributable to it, even after the meeting is deleted. | NFR-010 | One Audit module keeps an append-only record, written in the same transaction as the change. |
| GPU time is the dominant running cost (about $2 per hour on a cloud GPU instance). | Team session 2026-09-24 | GPU work is isolated on its own host, which can be sized, placed and switched off without touching the rest. |
| One team of four, one repository, one semester. | [Team Charter](../../TeamCharter.md) | No microservices: there are no independent release cycles to gain, while the full cost of operating a distributed system would still be paid. |

## 2. Architectural style

**A modular monolith with broker-driven worker processes.**

- **One codebase, one container image, four entry points.** `web` serves the HTTP interfaces,
  `scheduler` runs periodic jobs, and `asr-worker` and `notes-worker` consume jobs from the broker.
  Each entry point is a separate process with its own lifecycle, started by a different command.
  Operator commands, such as issuing a registration link, run as one-off commands of the same image.
- **Layered inside the backend.** Each backend module has an API, a domain and a persistence layer,
  and owns its own tables. The API layers of all modules live in one `api` package, one subpackage
  per module, so that the web framework stays out of the domain and persistence code (rule 6).
- **Client–server at the edge.** The Chrome extension, the web SPA and the user's MCP client talk to
  the backend over HTTPS.
- **Asynchronous messaging between the backend and the workers.** The backend orchestrates the
  pipeline; the workers are stateless consumers.

### Dependency rules

1. Worker code never imports backend modules or the database layer. The backend and the workers
   share only the Job contracts library and framework-free utilities, such as logging.
2. Workers have no access to PostgreSQL. Everything a job needs arrives in its message, audio is
   read through a presigned URL, and results return as messages.
3. On the backend side, only the Processing module talks to the broker.
4. Every read of meeting content goes through Meetings, which consults Access Policy.
5. Every change an account makes to meeting content or access writes an audit event through Audit,
   in the same transaction as the change. The module that performs the change writes it.
6. Only the `api` package imports the web framework. A backend module calls only the modules below
   it in the component diagram: Capture, Export, Admin & Monitoring and Retention; then
   Processing; Meetings; Access Policy; Accounts & Workspaces; and Notifications and Audit at the
   bottom. A call upwards goes through an interface the lower module declares.

Rules 1 and 6 are checked on every commit and in CI by the import-linter contracts in
`pyproject.toml`, which also let only Processing and the workers use the job contracts (rule 3).

### Alternatives considered

| Alternative | Why it was rejected |
|---|---|
| Microservices, one service per capability | The benefit of microservices is independent ownership and release by separate teams. With one team and one repository that benefit is absent, while distributed transactions, per-service data stores and several deployment pipelines would still have to be paid for. |
| A single-process monolith, with models loaded in the web process | A GPU out-of-memory error or a model crash would take the web application down (NFR-015), and the web host would need a GPU. |
| Choreography: the transcript event consumed by both the backend and the notes worker | Notes need the context set, the preset and the provider configuration, which only the backend can assemble under the access rules (FR-019, FR-037). Notes could also arrive before the transcript is saved, and regeneration (FR-025) starts from the backend anyway. |
| A database table as the job queue | With several workers, a shared table needs claiming and skipping logic that a broker provides natively. A queue also gives backpressure: the GPU takes one job at a time while peaks wait in the queue. |
| Splitting the ASR worker into a thin worker on the main host and a model server on the GPU host | The main host cannot open any connection to the GPU host ([ADR-008](decisions/ADR-008.md)), so it could not call a model server there; for the same reason the notes worker runs beside its model on the GPU host. No standard API covers recognition with glossary biasing and diarization either, and a job of several minutes would need an asynchronous API on the model server, duplicating the broker. The choice is internal to the Transcription pipeline and can be revisited without changing the messages. |

## 3. Components

![Component diagram](uml/component-diagram.svg)

Source: [uml/component-diagram.puml](uml/component-diagram.puml)

### Clients

| Component | Responsibility | Requirements |
|---|---|---|
| Chrome extension | Consent confirmation, tab and microphone capture, chunked upload, reading participant names and the active speaker from the Meet page. | FR-009, FR-010, FR-011, FR-016 |
| Web SPA | The user interface for workspaces, meetings, transcripts, notes, sharing, export and administration; file upload. | FR-013, FR-031, FR-032 and the interface side of the other FRs |
| MCP client | The user's own AI assistant; external to Whadio. | FR-043, FR-044 |

### Backend modules

| Component | Responsibility | Requirements |
|---|---|---|
| Capture | Capture sessions, the workspaces and folders a recording can be delivered to, idempotent chunk storage, assembling the recording, validating uploaded files. | FR-009, FR-010, FR-012, FR-013 |
| MCP Server | The MCP interface: authenticates personal keys and exposes the key owner's meetings as tools. | FR-043, FR-044 |
| Accounts & Workspaces | Registration in the instance's registration mode, invitation links and their cancellation, password reset, links issued by the operator, sign-in and sessions, workspaces, membership and roles, LLM provider configuration, MCP keys. Checks workspace-administration permissions against the member's role. | FR-001–FR-003, FR-005–FR-008, FR-021, FR-043, FR-047–FR-049, NFR-018 |
| Access Policy | Decides who may read which meeting: workspace role, per-meeting restriction, share grants and redaction. A share grants reading only to the account its creator approved; opening its link otherwise records an access request for the creator. | FR-004, FR-037–FR-039, FR-044, NFR-007–NFR-009 |
| Meetings | Meetings, folders, transcript and notes versions, speaker labels, naming, glossary, playback. The single read path for meeting content. Enforces the meeting cap: when a meeting is queued, counts the queued and later meetings across the workspaces of its workspace's Owner, and evicts the earliest-created one if the cap is exceeded. | FR-017, FR-027–FR-036, NFR-003 |
| Processing | The pipeline's orchestrator: publishes jobs, consumes results, tracks processing state, names diarized speakers from the Meet timeline that Capture stored, assembles the context set, limits regeneration. | FR-012, FR-014–FR-016, FR-018–FR-020, FR-022, FR-023, FR-025, FR-026 |
| Export | Markdown and VTT export with the consent notice and attribution. | FR-040–FR-042 |
| Notifications | Email to members when processing finishes or fails, before recordings expire, and when the meeting cap evicts a meeting; to a share's creator when an account requests access; registration, invitation and password-reset links to the address they are for. | FR-001, FR-006, FR-024, FR-038, FR-046, FR-048, NFR-003 |
| Retention | Deletes recordings 90 days after the meeting and triggers the warning 7 days before deletion. | FR-046 |
| Admin & Monitoring | The administrator dashboard: queue, failures, load and model usage, without meeting content. | FR-045 |
| Audit | The append-only record of who changed a meeting's content or access: actor, action, target IDs and time, never content. Written by Meetings, Access Policy and Accounts & Workspaces; no API reads it, and the operator consults it in the database. | NFR-010 |

The Web API has no component of its own: each module serves its own resources through its API
layer, in the module's subpackage of `api`. Session authentication is a request dependency that Accounts & Workspaces provides to every Web
API route that needs a signed-in user. MCP Server, by contrast, is a component, because it carries behaviour of its own: a separate
protocol, authentication by personal key, the tool definitions, and the rule that a key reaches only
its owner's accessible meetings (FR-043, FR-044).

Sessions and extension tokens are rows in PostgreSQL that hold only a hash of the token, so signing
out or resetting a password deletes them, and any `web` instance can check them. Signed cookies were
rejected because they cannot revoke a single extension token on sign-out, and an in-process store
because it breaks with a second `web` instance and signs everyone out on restart; a separate cache
would add a service for no gain at this scale.

Access Policy governs meeting content. Workspace administration, such as inviting members or
configuring the provider, is checked by Accounts & Workspaces against the member's role.

### Worker modules

| Component | Responsibility | Requirements |
|---|---|---|
| Transcription pipeline | Audio normalisation, speech recognition with glossary biasing (Parakeet or Whisper), diarization (pyannote) into numbered speakers. | FR-015, FR-029 |
| Notes pipeline | Builds the prompt from the preset, transcript and context set; calls the built-in model or the configured provider; proposes the meeting name. | FR-018, FR-021–FR-023, FR-033 |

### Infrastructure

| Component | Role |
|---|---|
| PostgreSQL | The backend's data; each module owns its tables. |
| Object storage (S3-compatible) | Audio chunks and recordings. Any server that implements the S3 API with presigned URLs fits; the product is a deployment choice (for example SeaweedFS or Garage). |
| Message broker (RabbitMQ) | Job and result queues between the backend and the workers. |
| LLM runtime | Ollama, serving the built-in model through its native chat API ([ADR-007](decisions/ADR-007.md)). |
| LLM provider | An external API used only when the workspace Owner configured a key. |
| SMTP relay | Delivers notification email and the registration, invitation and password-reset links. Optional in `invite-only` mode; without it, no email is sent, so the instance sends no notifications (FR-047). |

## 4. Runtime units

The deployable processes, all but the off-the-shelf services built from the same image.

| Unit | Runs | Host | Instances |
|---|---|---|---|
| `web` | All backend modules except Retention; consumes `processing.results` | Main host | 1, stateless; more can run behind nginx |
| `scheduler` | Retention and recording deletion, deleting expired sessions and registration, invitation and password-reset links, returning processing jobs whose message or result was lost to the queue, and sending or removing notification outbox entries | Main host | Exactly 1 |
| `notes-worker` | Notes pipeline | GPU host, with the built-in model; a standby on the main host, with the external provider | 1 or more, competing consumers; 1 standby |
| `asr-worker` | Transcription pipeline | GPU host; a standby on the main host, on its CPU | 1 per GPU; 1 standby |
| `llm-runtime` | The built-in language model, on Ollama | GPU host | 1 |
| SSH tunnel | The GPU host's SSH connection to the main host, forwarding to the broker and nginx | GPU host | 1 |
| `nginx`, `postgres`, `rabbitmq`, `object-storage` | Off-the-shelf services | Main host | 1 each |

The notes worker needs no GPU: the model runs in `llm-runtime`, and the worker only builds the
prompt and calls it. On the GPU host the two run side by side, so the model's API never crosses the
hosts. A deployment that writes every note with an external provider runs no `llm-runtime`.

The standby workers on the main host take jobs only while the GPU host's workers are absent
([§8](#8-deployment)).

Database migrations are packaged in `whadio.migrations` and run through the CLI as a separate
composition root. That runtime may load all module models to populate schema metadata; backend
modules, workers and other runtimes do not import it. This adds no backend-module dependency.

## 5. Interfaces

The interfaces between the components in the [component diagram](#3-components). Endpoint paths and
message schemas are specified with the API design, not here.

| Interface | Provider → consumers | Protocol | Purpose | Authentication |
|---|---|---|---|---|
| Web API | Accounts & Workspaces, Meetings, Processing, Export, Admin & Monitoring → Web SPA | HTTPS, JSON | Workspaces, members, meetings, transcripts, notes, glossary, sharing, export and administration; the SPA polls a meeting's processing state. | Session |
| Capture API | Capture → Chrome extension, Web SPA | HTTPS | The workspaces and folders the user can deliver a recording to; resumable upload of a recording in chunks, with the speaker events observed during each; upload of an existing file. | Session, or a token issued to the extension at sign-in |
| MCP | MCP Server → the user's AI assistant | MCP over HTTPS | Listing, searching and reading the meetings the key's owner has access to. | Personal key, stored hashed |
| Job queues | Message broker ↔ Processing, Transcription pipeline, Notes pipeline | AMQP | Transcription and notes jobs from the backend to the workers; progress, results and failures back. | Separate broker credentials per runtime unit; workers accept only jobs that the backend's user published |

**Job delivery.** A worker acknowledges a job only after publishing its result, so every job is
delivered at least once and the backend ignores a duplicate result. Each worker takes one job at a
time, which gives backpressure: load peaks wait in the queue instead of overloading the GPU. A job
that keeps failing is retried up to a limit and then recorded as failed. A job whose message or
result is lost, so that no worker starts or finishes it within a time limit, is handed back to the
publisher by the scheduler, and one that has used its attempts is failed instead of published. A job
carries everything the worker needs, so workers never read the database; audio is fetched through a
time-limited presigned URL, and a workspace's own provider key travels only to the notes worker on
the main host. Worker credentials can publish to any queue, so a worker accepts only jobs that the
backend's broker user published. A worker whose job contracts differ from the backend's takes no
jobs, so a host that runs an older release leaves them to the other workers.

**Infrastructure.** The backend uses PostgreSQL over SQL and object storage over the S3 API, and
sends email to the SMTP relay over SMTP with STARTTLS. The notes worker on the GPU host calls
`llm-runtime` on the same host over Ollama's native HTTP chat API, and the standby notes worker on
the main host calls the configured provider over HTTPS.

## 6. Main flow

The critical scenario: a member records a Google Meet call, and the transcript and notes reach
them.

![Sequence diagram of the meeting pipeline](uml/sequence-meeting-pipeline.svg)

Source: [uml/sequence-meeting-pipeline.puml](uml/sequence-meeting-pipeline.puml)

1. **Capture.** After the member confirms consent, the extension opens a capture and streams audio
   chunks together with the speaker events it reads from the Meet page. Each acknowledged chunk is
   stored at once.
2. **Interrupted capture.** If the connection is lost or the tab is closed, the chunks already
   acknowledged stay stored, but only an explicit completion request assembles and queues a
   recording. Finalising an interrupted capture is out of scope (#292,
   `requirements.md`, "Out of scope"): its meeting stays in `recording` until a member deletes it
   (FR-036).
3. **Transcription.** The ASR worker takes the job, reports that it started, fetches the audio,
   and returns the transcript with numbered speakers. The backend names them from the speaker
   events the extension sent where the match is unambiguous, saves it, and the member can read it
   while the notes are still being generated.
4. **Notes.** The backend assembles the preset, the provider and the context set, excluding
   restricted meetings, and queues the notes job. The notes worker returns the notes, the proposed
   name and the meetings used as context. *The per-workspace provider is designed; not built yet:
   today each deployment sets the provider on the notes worker.*
5. **Delivery.** The backend saves the notes, applies the proposed name as the meeting's name,
   marked as generated, marks the meeting processed and reserves an email to the member in the
   same transaction; the scheduler sends it. The SPA shows the transcript and notes and prompts
   for a name, prefilled with the generated one; if the member does not answer, the generated name
   stays (FR-033).

## 7. Failure behaviour

How the architecture meets fault tolerance (NFR-015) and recoverability (NFR-014).

| Failure | What keeps working | What happens to new work |
|---|---|---|
| GPU host down | Everything; recordings keep arriving and are processed. | Within about a minute, the standby workers on the main host take the transcription and notes queues. A job the GPU host held returns to its queue once the broker notices the lost connection; the standby runs it again from the beginning, and the attempt counts toward the delivery limit. On the main host's CPU, NFR-002 does not hold, and the longest allowed recording takes about a day; notes come from the external provider. When the GPU host returns, it takes new jobs at once. The standby finishes only the jobs it holds, so a long recording still finishes late on the main host, and the standby takes no other transcription until then. |
| No ASR worker on either host | Everything except new transcripts; recordings keep arriving. | Jobs wait in `transcription.requests` and run when a worker returns. A job no worker starts within 2 days is published again as one more attempt. When a worker returns, each queued copy whose 24-hour audio link has expired also uses an attempt, so an outage of about 5 days or more can fail a waiting meeting, with a notice; with no worker at all, the meeting fails after 10 days. |
| Notes worker down, or its LLM runtime or model missing when it starts | Transcripts are readable. | The standby notes worker on the main host takes the notes jobs. With no notes worker on either host, they wait in `notes.requests`, and the meeting shows its transcript while processing. If the runtime fails while its worker runs, the worker reports its jobs as temporary failures, which are retried up to the limit. |
| The configured provider fails | Transcripts are readable. | The job is retried for a temporary failure; a permanent or exhausted failure marks the meeting failed with its cause. Offering generation with the built-in model (FR-023) is designed, not built yet. |
| Notes generation fails, so no name is proposed | The transcript and the meeting itself. | The meeting keeps a default name built from its date and time until the member names it or notes are regenerated (FR-033). |
| The proposed name is not one a member could give: nothing visible in it, or a control character | The transcript and the notes, which are saved. | The proposed name is not applied; the meeting keeps the name it had until the member names it (FR-033). |
| A job fails repeatedly | Everything else. | Past the delivery limit, the meeting is failed with the cause and the member is notified (FR-014, FR-024). |
| A job's message is lost (a purged queue, a recreated broker volume) | Everything else. | 2 days after the publish, the scheduler hands the job back to the publisher as one more attempt, and the meeting is processed from the new message; a job whose attempts are used up is failed as timed out, and the member is notified (FR-014, FR-024). |
| A worker is lost with a job's result (a host that does not come back, a deleted results queue) | Everything else. | Once the job has run past its type's limit, 5 h for transcription, over a day where a standby transcribes on the CPU, and 1 h for notes, all above the workers' own timeouts, the scheduler hands it back to the publisher; its attempt was counted when it started. A job whose attempts are used up is failed as timed out, and the member is notified. A redelivered job reports its start again, which restarts its limit. |
| The extension loses its connection | Acknowledged chunks stay stored. | The extension retries, then saves the recording to the browser's downloads for a manual upload. The capture is never finalised (out of scope, #292); the member deletes its meeting (FR-036). |
| Broker down | Reading, editing, sharing, export. | Meetings stay `queued`; `web` keeps retrying their unpublished jobs and publishes them once the broker is back. |
| Object storage slow or down | Everything that does not move recordings: transcripts, notes, sharing, signing in. | Storage calls give up after a short timeout, and reads and deletes after a few spaced retries, so an upload, a capture chunk or the completion of a capture is refused with `503` instead of hanging; the extension retries its chunks and, if storage stays down, saves the call locally. A transcription job that cannot fetch its recording is retried, and recordings due for deletion are deleted on a later scheduler pass. |
| SMTP relay down | Everything except email; existing accounts sign in as usual. | Registration, invitation and password-reset links cannot be delivered, so new registrations and resets in `verified` mode cannot complete; notifications are not delivered. The operator can still issue registration and reset links from the command line (FR-049). |
| Main host down | Nothing. | Availability is deliberately not among the requirements: a single main host cannot guarantee it. |

The notices above go to the uploader for the meeting's own processing. A regeneration a member
asked for sends none, since its requester follows it on the meeting page (FR-024).

## 8. Deployment

![Deployment diagram](uml/deployment-diagram.svg)

Source: [uml/deployment-diagram.puml](uml/deployment-diagram.puml)

### Nodes

| Node | Runs | Exposed |
|---|---|---|
| User's computer | Chrome with the extension, the Meet tab and the SPA; the user's MCP client | — |
| Main host (Linux, CPU only) | Docker Compose profile `core`: nginx, one-shot `migrate`, `web`, `scheduler`, the standby `notes-worker`, PostgreSQL and RabbitMQ; profile `gpu` on the CPU: the standby `asr-worker`; profile `storage`: bundled S3-compatible storage | HTTP 80 (redirect only), HTTPS 443 (nginx), SSH with keys only |
| GPU host (Linux or WSL2 on Windows, NVIDIA GPU) | Docker Compose: `asr-worker`, `notes-worker` and `llm-runtime` on a network with no internet or home-network access; the SSH tunnel, the only container with egress | Nothing; it opens the SSH connection to the main host itself |
| Third parties | LLM provider API, SMTP relay | — |

nginx redirects HTTP to HTTPS, terminates TLS, serves the SPA, proxies the Web, Capture and MCP
interfaces to `web`, and, with bundled storage, proxies access-checked presigned recording GET and
HEAD requests to object storage. With an external S3-compatible service, presigned HTTPS links
point directly to that service. nginx streams recording and chunk request bodies without disk
buffering, allows 501 MiB only on the recording-upload route and 9 MiB only on the chunk route,
keeps a 1 MiB default elsewhere, and rate-limits sign-in, registration, password-reset and
invitation requests per client address. Only the
isolated Compose proxy subnet is trusted to supply forwarded client headers. There is no load balancer: one `web`
instance is enough at the project's scale, and more can be added as an nginx upstream later.

The GPU host joins the main host through an SSH connection that it opens itself
([ADR-008](decisions/ADR-008.md)). It signs in as a dedicated user that can only forward to two
loopback ports of the main host: the broker's and nginx's. Its workers take jobs and return results
through the first, and fetch audio through the second with the job's presigned link, so this layout
uses bundled storage behind nginx. The main host has no route to the GPU host and cannot open any
connection to it. The connection works with the GPU host behind NAT, so that it can be a team
member's computer, and the GPU host holds no database or storage credentials.

On the GPU host, the containers run on a network with no internet or home-network access, and the
SSH tunnel is the only container with egress. The models are downloaded with internet access before
the workers start. The workers run read-only, without Linux capabilities and with no host folders
mounted. On Windows, the containers run in a dedicated WSL distribution with drive auto-mounting and
Windows interoperability turned off.

The main host runs its own `asr-worker`, on the CPU, and `notes-worker`, with the external provider,
as standby consumers of the same queues. The GPU host's workers consume with a higher priority. A
standby worker consumes only while no other consumer is on its queue; when one appears, the standby
stops taking new jobs and finishes the ones it holds. The notes worker with the built-in model does
not start without its runtime and model, and a worker whose job contracts differ from the backend's
does not consume, so in both cases the queue stays with the standby. Because the notes can come from
the external provider, every workspace states that provider (FR-021).

### Deployment profiles

- **Two hosts (reference production).** The layout above. The GPU host stays on so that NFR-002
  holds; starting it only when jobs are waiting would add boot and model-loading time to the
  turnaround. While it is off, the standby workers keep processing at CPU speed, and NFR-002 does
  not hold. The standby `asr-worker`'s time limit covers the longest allowed recording at that
  speed, about a day, so no recording fails for being long. The `ollama` profile is enabled only
  when the deployment uses the built-in model.
- **One host (self-hosting, development).** Both Compose profiles run on a single machine with a
  GPU, with no SSH connection and no standby workers. On a machine without a GPU, the quantized CPU models are used (see the
  hardware assumptions in the [project description](../../Project-Description.md)); the `gpu`
  profile still names the ASR placement but reserves no GPU unless `compose.cuda.yaml` is selected.
  An external notes provider leaves `ollama` disabled. Enable the `storage` profile for bundled
  SeaweedFS, or configure any external S3-compatible endpoint. NFR-002 does not hold in this CPU
  layout. This is the layout `.env.production.example` ships.

### Registration modes

An instance admits accounts in one of two modes, set in its configuration (FR-047):

- **`verified`.** Open registration: the account exists only once the link sent to its address is
  opened, and a forgotten password is reset by email (FR-001, FR-048). Reference production and
  development use it; in development a mail catcher stands in for the SMTP relay. `web` refuses to
  start in this mode without an SMTP relay configured, so a missing relay shows at startup rather
  than at the first registration.
- **`invite-only`.** The default of the self-hosting profile. There is no open registration: an
  account is created by redeeming a workspace invitation, whose link the Moderator hands over, or
  from a registration link the operator issues. Every account is therefore vouched for by a
  Moderator or the operator, and a share reaches only accounts that already exist. The SMTP relay
  is optional; without it the instance sends no notifications.

In both modes the operator can issue a registration link for an address, or a password-reset link
for an account, from the command line, and hands it over (FR-049). This creates an instance's first
account, and is the only way to recover a password in `invite-only` mode.

In both modes no account's address is only typed in at sign-up: it is proven by an opened link, or
taken from an invitation or an operator's link (NFR-018). Invitations are single-use links in both
modes, so accepting one works the same way in each. Switching modes affects new requests only:
links already issued keep working until they expire.

| Alternative | Why it was rejected |
|---|---|
| Open registration without verification, offered for self-hosting | Anyone could register someone else's address: take an invitation addressed to it, pose as its owner in a share access request, or hold the address so its owner cannot register. It also allows bot sign-ups. |
| Registering with a password first and verifying the address afterwards | Whoever registers an address first sets its password, and its owner may then verify that account by opening the link. Setting the password only after the link is opened rules this out. |
| Unverified accounts with limited rights until the address is proven | The address can still be held by someone else, and every action would need a check of the account's state. |
| Sign-in by an emailed link instead of a password | Every sign-in would depend on the SMTP relay, so a mail outage would lock out every account. |

## 9. Evolution

The architecture leaves room for these changes without restructuring:

- **Starting the GPU host on demand** when `transcription.requests` is not empty, since jobs already
  wait durably in the queue.
- **More `web` instances** behind nginx, since `web` keeps no state in memory except the counts of
  failed sign-ins and MCP authentications (#89). Each instance counts its own, so until those
  counts move to PostgreSQL, `n` instances allow `n` times the configured limits.
- **A separate GPU for `llm-runtime`** if note generation becomes the bottleneck: only the placement
  of the runtime and the notes worker changes.
- **Post-correction of low-confidence words** by the built-in model, using the workspace glossary,
  inside the Transcription pipeline and without changing any message. It is deferred because it
  needs requirements that do not yet exist: corrected words marked apart from recognised ones, and
  correction restricted to the built-in model. It would also keep `llm-runtime` running for every
  transcription, including in workspaces that use their own provider.

## AI Usage

This document and its diagrams were prepared and revised with the assistance of Claude Code (Claude
Opus 5.5) with the later additions from OpenAI Codex. The architecture follows the decisions of the team's working session of 2026-09-24 and
the architecture-lead decisions that followed it. The author reviewed and edited the content, and
the document is reviewed through a pull request before merging.

Claude Code noted the in-memory failure counts of #89 under section 9.
