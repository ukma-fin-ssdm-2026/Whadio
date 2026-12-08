# Public instance on Google Cloud

The public instance runs at <https://app.whadio.com>. It is the single-host production stack from
the README's [Deploying](../../README.md#deploying) section on one Google Cloud VM: CPU
transcription, notes written by Claude through the Anthropic API, and `verified` registration:
anyone can create an account through an emailed link. This guide records how the instance is
built, so that it can be rebuilt from an empty Google Cloud account, and how it is operated.

`whadio.com` itself is reserved for a separate site and is not part of this setup.

## What runs where

| Resource | Name and settings |
|---|---|
| Project | ID `whadio`, on a free-trial billing account |
| Region and zone | `europe-north1`, `europe-north1-c` |
| VM | `whadio-1`: `e2-standard-2` (2 vCPU, 8 GB), Ubuntu 24.04 LTS, 80 GB `pd-balanced` disk, network tag `whadio-web` |
| Static IP | `whadio-ip`, regional, attached to `whadio-1` |
| Firewall | `whadio-web` allows TCP 80 and 443 to the tag; the default `default-allow-ssh` allows SSH with a key only; the default RDP rule is deleted |
| Service account | `whadio-vm`, attached to the VM; its only permission is reading the `whadio-env` secret |
| Secret | `whadio-env` in Secret Manager: the whole `.env` file of the stack |
| Domain and DNS | `whadio.com`, registered with Cloud Domains with automatic renewal; Cloud DNS zone `whadio-com` with an `A` record for `app.whadio.com` |
| Backups | Snapshot schedule `whadio-daily`: the VM's disk at 03:00 UTC, kept for 7 days |
| TLS | Let's Encrypt certificate for `app.whadio.com` from `certbot` on the VM |
| Mail relay | Brevo, free plan (300 emails a day): `smtp-relay.brevo.com:587` with STARTTLS, sender `no-reply@whadio.com`, domain records in the zone `whadio-com` |
| Stack | `/opt/whadio`, a checkout of the deployed commit owned by the `deploy` user, with `COMPOSE_PROFILES=core,gpu,storage` and that commit's images from GHCR; [automatic deploys](automatic-deploys.md) keep it on `main` |
| GPU host | Optional: a PC that runs the workers and Ollama behind SSH tunnels it opens to the VM, while the VM's workers stand by; [GPU host of the public instance](gpu-host.md) sets it up |

## Building it from scratch

You need a Google account with a payment card, the [Google Cloud
CLI](https://cloud.google.com/sdk/docs/install) on your computer, an Anthropic API key, and a
Hugging Face read token whose account has accepted the terms of
`pyannote/speaker-diarization-community-1`.

### 1. Project and billing

In the Google Cloud console:

1. Start the free trial. It gives a credit for 90 days. Do not activate the full account during
   the trial: until then, Google stops the resources when the credit ends instead of charging the
   card.
2. Create a project and link it to the trial billing account. Project IDs are unique across Google
   Cloud, so a new project gets an ID other than `whadio`. The commands below write it as
   `PROJECT_ID`: replace it with the new project's ID.
3. Under **Billing → Budgets & alerts**, create a budget for the project with email alerts at 50%,
   75% and 90%.

In the Anthropic Console, give the instance its own workspace with a monthly spend limit, and
create the API key in that workspace.

### 2. The command-line tool

```bash
gcloud init
```

```bash
gcloud config set project PROJECT_ID
```

```bash
gcloud config set compute/region europe-north1
```

```bash
gcloud config set compute/zone europe-north1-c
```

```bash
gcloud services enable compute.googleapis.com secretmanager.googleapis.com dns.googleapis.com domains.googleapis.com
```

### 3. Network, service account and VM

```bash
gcloud compute addresses create whadio-ip --region=europe-north1
```

```bash
gcloud compute firewall-rules create whadio-web --network=default --allow=tcp:80,tcp:443 --target-tags=whadio-web
```

```bash
gcloud compute firewall-rules delete default-allow-rdp
```

The default Compute Engine service account can hold the Editor role on the whole project, so the
VM gets its own account without any role:

```bash
gcloud iam service-accounts create whadio-vm --display-name="Whadio VM"
```

```bash
gcloud compute instances create whadio-1 \
  --machine-type=e2-standard-2 \
  --image-family=ubuntu-2404-lts-amd64 --image-project=ubuntu-os-cloud \
  --boot-disk-size=80GB --boot-disk-type=pd-balanced \
  --address=whadio-ip \
  --tags=whadio-web \
  --service-account=whadio-vm@PROJECT_ID.iam.gserviceaccount.com \
  --scopes=cloud-platform
```

```bash
gcloud compute resource-policies create snapshot-schedule whadio-daily --region=europe-north1 --daily-schedule --start-time=03:00 --max-retention-days=7
```

```bash
gcloud compute disks add-resource-policies whadio-1 --resource-policies=whadio-daily
```

### 4. Domain and DNS

1. In the console, open **Network services → Cloud Domains**, register `whadio.com` and choose
   Cloud DNS for it. The registration creates the zone `whadio-com`, but no address record.
   `whadio.com`, its zone and the record for `app.whadio.com` already exist in the project
   `whadio`. To keep that name when you rebuild, skip the registration and use the second command
   of the next step. To use a domain you control instead, use its name in place of
   `app.whadio.com` throughout this guide.
2. Point `app.whadio.com` at the static IP. In a new zone, create the record:

   ```bash
   gcloud dns record-sets create app.whadio.com. --zone=whadio-com --type=A --ttl=300 --rrdatas="$(gcloud compute addresses describe whadio-ip --region=europe-north1 --format='value(address)')"
   ```

   If the record already exists, point it at the new address instead. `--project=whadio` names
   the zone's project; the address comes from the project you build in:

   ```bash
   gcloud dns record-sets update app.whadio.com. --zone=whadio-com --project=whadio --type=A --ttl=300 --rrdatas="$(gcloud compute addresses describe whadio-ip --region=europe-north1 --format='value(address)')"
   ```

3. Wait until a public resolver returns the static IP's address, the one the second command
   below prints. Let's Encrypt refuses the certificate ("no valid A records") until it does, and
   a certificate run against the old address fails.

   ```bash
   dig +short app.whadio.com A @8.8.8.8
   ```

   ```bash
   gcloud compute addresses describe whadio-ip --region=europe-north1 --format='value(address)'
   ```

### 5. Configuration secret

Fill a copy of `.env.production.example` on your computer, as the README's Deploying section
describes, with `WHADIO_PUBLIC_URL=https://app.whadio.com/`, `WHADIO_REGISTRATION_MODE=verified`
and the relay settings from [Sending email](#sending-email): `web` refuses to start in `verified`
mode without a relay. Keep the copy outside the repository: git ignores `.env` only. Then store it
and let the VM read it:

```bash
gcloud secrets create whadio-env --data-file=PATH_TO_YOUR_COPY
```

```bash
gcloud secrets add-iam-policy-binding whadio-env --member=serviceAccount:whadio-vm@PROJECT_ID.iam.gserviceaccount.com --role=roles/secretmanager.secretAccessor
```

Delete the local copy afterwards; the secret is the copy that counts.

### 6. The VM

Connect to it:

```bash
gcloud compute ssh whadio-1
```

On the VM:

1. Install Docker Engine and the Compose plugin from Docker's apt repository, as [Docker's guide
   for Ubuntu](https://docs.docker.com/engine/install/ubuntu/) describes, and install `certbot`
   with `sudo apt install certbot`.
2. Create the `deploy` user, which runs the stack. The `docker` group can control every container,
   which is as much as root on this VM; the deploy key's forced command keeps the key from using
   that.

   ```bash
   sudo useradd --create-home --shell /bin/bash --groups docker deploy
   ```

3. Clone the repository into `/opt/whadio` as `deploy`, and fetch the configuration. The VM's
   Ubuntu image includes the Google Cloud CLI, which authenticates as `whadio-vm` for every user:

   ```bash
   sudo install -d -o deploy -g deploy /opt/whadio
   sudo -iu deploy git clone https://github.com/ukma-fin-ssdm-2026/Whadio.git /opt/whadio
   sudo -iu deploy sh -c 'cd /opt/whadio && umask 077 && gcloud secrets versions access latest --secret=whadio-env > .env'
   ```

### 7. TLS certificate

`certbot --standalone` answers Let's Encrypt on port 80, so nothing else may hold that port. If the
stack is already running, stop its nginx first
(`sudo -iu deploy sh -c 'cd /opt/whadio && docker compose stop nginx'`). Then:

```bash
sudo certbot certonly --standalone -d app.whadio.com
sudo install -d -o deploy -g deploy /opt/whadio/certs
sudo install -m 644 /etc/letsencrypt/live/app.whadio.com/fullchain.pem /opt/whadio/certs/fullchain.pem
sudo install -m 600 -o 101 -g 101 /etc/letsencrypt/live/app.whadio.com/privkey.pem /opt/whadio/certs/privkey.pem
```

The nginx image runs as uid 101, which must own the private key.

Install the renewal hooks now; [Renewing the certificate](#renewing-the-certificate) explains
them.

### 8. Start the stack and create the first administrator

Run the rest of this step as `deploy`:

```bash
sudo -iu deploy
```

```bash
cd /opt/whadio && docker compose config --quiet && docker compose up --detach --build --wait && docker compose ps
```

The first build downloads the Python dependencies, and the first transcription downloads the
models. Open <https://app.whadio.com/health>, then create the first account and make it an
administrator:

```bash
docker compose exec web whadio links registration --email ADDRESS
```

```bash
docker compose exec web whadio admin grant --email ADDRESS
```

Hand the registration link to its owner privately, and run the second command after they complete
it.

### 9. Automatic deploys

Set up [automatic deploys](automatic-deploys.md). Their first deploy replaces the images that
step 8 built with the ones CI publishes for each commit of `main`.

## Operating the instance

### Updating to the latest `main`

Every push to `main` that changes code and passes CI deploys itself, as
[Automatic deploys of the public instance](automatic-deploys.md) describes. To deploy or roll back
a commit by hand, run `infra/deploy/deploy.sh SHA` in `/opt/whadio` as the `deploy` user. A new
required variable stops the deploy at `docker compose config`, which names it: add it to the
configuration first.

### Changing the configuration

Add a new version of the secret from your computer, then deploy the running commit again on the
VM. The script writes the new version to `.env` and returns to the running configuration if the
stack does not accept it:

```bash
gcloud secrets versions add whadio-env --data-file=PATH_TO_YOUR_COPY
```

```bash
sudo -iu deploy sh -c 'cd /opt/whadio && infra/deploy/deploy.sh "$(git rev-parse HEAD)"'
```

Secret Manager bills active versions beyond six, so disable old versions
(`gcloud secrets versions disable VERSION --secret=whadio-env`).

### Sending email

The scheduler sends every email from the notification outbox through the relay; `web` only needs
the relay to start in `verified` mode. Brevo signs mail for `whadio.com`, which needs these records
in the zone. Brevo shows relative names; `gcloud` needs the full name with a trailing dot, and so
does a CNAME target, or the zone name is appended a second time:

| Name | Type | Value |
|---|---|---|
| `whadio.com.` | TXT | `"brevo-code:…"` from Brevo; with another TXT at the apex, `update` the set with every value |
| `brevo1._domainkey.whadio.com.`, `brevo2._domainkey.whadio.com.` | CNAME | the DKIM targets Brevo shows |
| `_dmarc.whadio.com.` | TXT | `"v=DMARC1; p=none; rua=mailto:rua@dmarc.brevo.com"` |
| `mail.whadio.com.` | CNAME | `mail-whadio-com.brand.brevosend.com.` (return path) |
| `r.mail.whadio.com.`, `img.mail.whadio.com.` | CNAME | `mail-whadio-com.r.brand.brevosend.com.`, `mail-whadio-com.img.brand.brevosend.com.` |

For example:

```bash
gcloud dns record-sets create _dmarc.whadio.com. --zone=whadio-com --project=whadio --type=TXT --ttl=300 --rrdatas='"v=DMARC1; p=none; rua=mailto:rua@dmarc.brevo.com"'
```

Brevo authenticated the domain only once all of them resolved. Then add the sender
`no-reply@whadio.com`; on an authenticated domain it needs no confirmation code. Generate an SMTP
key under **Settings → SMTP & API → SMTP** and copy the **Login** shown there; the API key does
not work as the password. Then put the relay in the configuration secret, as in
[Changing the configuration](#changing-the-configuration):

```text
COMPOSE_SMTP_HOST=smtp-relay.brevo.com
WHADIO_SMTP__PORT=587
WHADIO_SMTP__STARTTLS=true
WHADIO_SMTP__USERNAME=BREVO_LOGIN
WHADIO_SMTP__PASSWORD=BREVO_SMTP_KEY
WHADIO_SMTP__FROM_ADDRESS=no-reply@whadio.com
```

`compose.yaml` passes the host to the containers as `WHADIO_SMTP__HOST`, so a line with that name
in the secret never reaches them. The from address takes no display name.

Before the first deploy with a relay, give up the notices queued while there was none, or the
first pass mails all of them. They are never sent, and the scheduler deletes them after the
outbox retention:

```bash
sudo -iu deploy sh -c 'cd /opt/whadio && docker compose exec -T postgres psql --username=postgres --dbname=whadio --command="UPDATE notification_outbox SET attempts = 100 WHERE sent_at IS NULL"'
```

When an email does not arrive, list the latest notices. A row with `sent_at` set was accepted by
the relay: look in Brevo's **Transactional → Email → Logs**, which also shows mail Brevo refused
after accepting it. A row with no attempts means the scheduler does not send; check that
`docker compose exec scheduler printenv WHADIO_SMTP__HOST` names the relay.

```bash
sudo -iu deploy sh -c 'cd /opt/whadio && docker compose exec -T postgres psql --username=postgres --dbname=whadio --command="SELECT kind, created_at, attempts, sent_at, last_error FROM notification_outbox ORDER BY created_at DESC LIMIT 10"'
```

If Brevo rewrites the links for click tracking, turn tracking off for transactional email: a
rewritten link carries the `#token=` of a registration, reset or invitation link through Brevo.

### Registration mode

The instance runs in `verified` mode: anyone can request a registration link at `/register`, and
password resets and invitations are emailed too. nginx limits these requests per client address.
To change the mode, set `WHADIO_REGISTRATION_MODE` to `verified` or `invite-only` in the
configuration secret and deploy again, as in
[Changing the configuration](#changing-the-configuration). Without a working relay, `web` refuses
to start in `verified` mode and the deploy returns to the running configuration. Links issued
before a switch keep working until they expire. The instance reports its mode:

```bash
curl -s https://app.whadio.com/api/v1/instance
```

### Renewing the certificate

The `certbot.timer` unit tries to renew twice a day once fewer than 30 days remain. A standalone
renewal needs port 80, and nginx reads the certificate from `certs/`, so three hooks stop nginx,
copy the renewed files and start nginx again, about 10 seconds without the site:

```bash
sudo tee /etc/letsencrypt/renewal-hooks/pre/whadio-stop-nginx.sh > /dev/null <<'EOF'
#!/bin/sh
cd /opt/whadio && docker compose stop nginx
EOF
sudo tee /etc/letsencrypt/renewal-hooks/deploy/whadio-copy-certificate.sh > /dev/null <<'EOF'
#!/bin/sh
set -eu
case "$RENEWED_LINEAGE" in */app.whadio.com) ;; *) exit 0 ;; esac
cd /opt/whadio
install -m 644 "$RENEWED_LINEAGE/fullchain.pem" certs/fullchain.pem
install -m 600 -o 101 -g 101 "$RENEWED_LINEAGE/privkey.pem" certs/privkey.pem
EOF
sudo tee /etc/letsencrypt/renewal-hooks/post/whadio-start-nginx.sh > /dev/null <<'EOF'
#!/bin/sh
cd /opt/whadio && docker compose start nginx
EOF
sudo chmod 755 /etc/letsencrypt/renewal-hooks/*/whadio-*.sh
```

The hooks run as root, so they name the checkout by its full path. The deploy hook copies only the
`app.whadio.com` certificate, because the hooks run for every certificate on the VM. A dry run checks the stop and start hooks, which stops and
starts nginx once; it does not run the deploy hook:

```bash
sudo certbot renew --dry-run
```

### Resizing the VM

The VM must be stopped to change its machine type, for example when transcription is too slow:

```bash
gcloud compute instances stop whadio-1
```

```bash
gcloud compute instances set-machine-type whadio-1 --machine-type=e2-standard-4
```

```bash
gcloud compute instances start whadio-1
```

The static IP stays attached. After the start, start every service again:

```bash
sudo -iu deploy sh -c 'cd /opt/whadio && docker compose up --detach --wait'
```

### Restoring from a snapshot

List the snapshots and create a disk from one:

```bash
gcloud compute snapshots list --filter="sourceDisk~whadio-1"
```

```bash
gcloud compute disks create whadio-restored --source-snapshot=SNAPSHOT --type=pd-balanced
```

The static IP stays attached to the old VM even while it is stopped, so remove it from the old VM
first:

```bash
gcloud compute instances delete-access-config whadio-1 --access-config-name=external-nat
```

Create the new VM from the restored disk, with the static IP and the settings of step 3, and give
its disk the snapshot schedule:

```bash
gcloud compute instances create whadio-2 \
  --machine-type=e2-standard-2 \
  --disk=name=whadio-restored,boot=yes \
  --address=whadio-ip \
  --tags=whadio-web \
  --service-account=whadio-vm@PROJECT_ID.iam.gserviceaccount.com \
  --scopes=cloud-platform
```

```bash
gcloud compute disks add-resource-policies whadio-restored --resource-policies=whadio-daily
```

On the new VM, start the stack and check the site through its public name:

```bash
sudo -iu deploy sh -c 'cd /opt/whadio && docker compose up --detach --wait'
```

```bash
curl -fsS https://app.whadio.com/health
```

Google's guest agent gives a new VM new SSH host keys, so the deploy job no longer recognises the
host. Record the new key in `DEPLOY_KNOWN_HOSTS`, as steps 6 and 7 of
[automatic deploys](automatic-deploys.md) describe.

### Costs

**Billing → Reports** in the console shows the spending, and the budget alerts mail the project's
owner. The disk, the static IP and the snapshots are billed even while the VM is stopped. The
domain renews automatically every year. Notes cost Anthropic API usage, up
to the workspace's spend limit. Brevo's free plan costs nothing up to 300 emails a day.

## Pitfalls met while building it

- Registering a domain with Cloud DNS creates no address record, and certbot fails until a public
  resolver returns one.
- The running stack's nginx holds port 80, so `certbot --standalone` fails until nginx stops.
- Google Cloud blocks outbound port 25 on every VM. Whadio's sender speaks STARTTLS only, so the
  relay must use port 587.
- Brevo accepts mail over SMTP before it checks the sender, so a refused sender shows only in its
  logs. Asked to confirm a sender with a code, it mails the code to that address, which has no
  mailbox here: authenticate the domain instead.
- Git ignores `.env` but no other name, so a filled copy such as `.env.prod` inside the
  repository can be committed by mistake.

## AI Usage

This guide was drafted with Claude Code from the commands used to build the instance and from the
instance's settings read with `gcloud`; Andrii Shalaiev reviewed it.
