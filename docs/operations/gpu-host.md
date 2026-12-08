# GPU host of the public instance

A GPU host runs the ASR worker, the notes worker and Ollama for the [public
instance](public-instance.md). It opens two SSH connections to the VM itself and forwards only
the VM's `127.0.0.1:5672` (RabbitMQ) and `127.0.0.1:443` (nginx). The VM cannot open any
connection to the GPU host. The VM keeps its own workers as standby consumers, so meetings are
processed while the GPU host is off.

The GPU host can be a native Linux machine or a Windows PC with WSL2, with or without an NVIDIA
GPU. [`compose.gpu-host.yaml`](../../compose.gpu-host.yaml) defines its services,
[`infra/gpu-host/vm-tunnel.sh`](../../infra/gpu-host/vm-tunnel.sh) allows the tunnels on the VM,
and [`infra/gpu-host/setup.sh`](../../infra/gpu-host/setup.sh) sets the GPU host up.

## Before you start

- The failover changes of #472 must be deployed on the VM: consumer priority, standby mode and the
  worker guards.
- You need the VM's static IP address:

  ```bash
  gcloud compute addresses describe whadio-ip --region=europe-north1 --format='value(address)'
  ```

- You need the values of `RABBITMQ_ASR_PASSWORD` and `RABBITMQ_NOTES_PASSWORD` from the
  `whadio-env` secret, and a Hugging Face read token whose account accepted the conditions of
  `pyannote/speaker-diarization-community-1`.

## 1. The VM

Connect with `gcloud compute ssh whadio-1`. Print the line that pins the VM's host key, and copy
it to a file on the GPU host, for example `~/whadio-vm.known_hosts`:

```bash
cd /opt/whadio && sudo infra/gpu-host/vm-tunnel.sh status
```

Put the VM's workers in standby mode. On your computer, outside the repository, add a new version
of the configuration secret, as [Changing the
configuration](public-instance.md#changing-the-configuration) describes:

```bash
gcloud secrets versions access latest --secret=whadio-env > whadio-env
```

Set these lines in `whadio-env`, replacing any earlier value of the same variable:

```bash
WHADIO_ASR__STANDBY=true
WHADIO_NOTES__STANDBY=true
WHADIO_STORAGE__PUBLIC_ENDPOINT_URL=https://app.whadio.com
WHADIO_ASR__JOB_TIMEOUT=P1DT4H
WHADIO_JOB_RECOVERY__TRANSCRIPTION_RUNNING_LIMIT=P1DT5H
```

```bash
gcloud secrets versions add whadio-env --data-file=whadio-env && shred -u whadio-env
```

Then deploy the running commit again on the VM:

```bash
sudo -iu deploy sh -c 'cd /opt/whadio && infra/deploy/deploy.sh "$(git rev-parse HEAD)"'
```

The presigned links now point to `https://app.whadio.com`, which the GPU host reaches through its
HTTPS tunnel. `P1DT4H` covers the longest recording the ASR worker accepts, 4 hours by default,
at about seven times its length on the VM's CPU; `P1DT5H` stays above that limit plus the
worker's startup time and its 5-minute margin. A long recording then finishes late on the VM
instead of failing, but while it runs the VM takes no other transcription. A lost transcription
result now takes about a day to recover, and the GPU host keeps its own shorter limit. The web
keeps the Anthropic provider, so the notice in every workspace's settings stays true: the
GPU host writes notes with Ollama, and the VM's standby worker with Claude.

## 2. A Windows PC

Skip this step on a native Linux machine. Run the PowerShell commands as an administrator. These
steps were not tested on a Windows PC.

1. Install the current NVIDIA driver for Windows from nvidia.com. It gives WSL2 access to the GPU.
   Do not install an NVIDIA driver inside the distribution.
2. Create a distribution that is used for nothing else, so that the GPU host's settings do not
   touch your own distribution:

   ```powershell
   wsl --update
   wsl --install Ubuntu-24.04 --name whadio-worker
   ```

3. In `whadio-worker`, install Docker Engine from Docker's apt repository, as [Docker's guide for
   Ubuntu](https://docs.docker.com/engine/install/ubuntu/) describes, not Docker Desktop. Install
   the NVIDIA Container Toolkit as [NVIDIA's
   guide](https://docs.nvidia.com/datacenter/cloud-native/container-toolkit/latest/install-guide.html)
   describes, then connect it to Docker and check that a container sees the GPU:

   ```bash
   sudo nvidia-ctk runtime configure --runtime=docker && sudo service docker restart
   ```

   ```bash
   sudo docker run --rm --gpus all ubuntu:24.04 nvidia-smi
   ```

4. Keep the distribution running. WSL stops a distribution that no `wsl.exe` is attached to, even
   while dockerd runs in it. This task starts one at logon and never ends it:

   ```powershell
   $action = New-ScheduledTaskAction -Execute "wsl.exe" -Argument "-d whadio-worker --exec sleep infinity"
   $trigger = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME
   $settings = New-ScheduledTaskSettingsSet -ExecutionTimeLimit ([TimeSpan]::Zero) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
   Register-ScheduledTask -TaskName "Whadio worker" -Action $action -Trigger $trigger -Settings $settings
   ```

5. Turn off sleep and hibernation on mains power:

   ```powershell
   powercfg /change standby-timeout-ac 0
   powercfg /change hibernate-timeout-ac 0
   ```

6. In the BIOS or UEFI settings, set "Restore on AC power loss" (also called "AC back" or "After
   power failure") to "Power on".
7. Turn on automatic logon with [Autologon](https://learn.microsoft.com/sysinternals/downloads/autologon),
   which stores the password encrypted. The task in item 4 starts only after a logon, so without
   automatic logon the GPU host stays off after a blackout. The cost: anyone at the PC gets your
   Windows session without a password.

## 3. The GPU host

In the GPU host's Linux, clone the repository and run the first step. It creates the user
`whadio-gpu` and `/opt/whadio-gpu-host`, generates the tunnel key, and asks for the two broker
passwords and the Hugging Face token without showing them:

```bash
git clone https://github.com/ukma-fin-ssdm-2026/Whadio.git ~/whadio && cd ~/whadio
```

```bash
sudo infra/gpu-host/setup.sh init --vm-host VM_IP --known-hosts ~/whadio-vm.known_hosts
```

It prints a command with the new public key. Run that command on the VM in `/opt/whadio`. It
creates the user `whadio-tunnel` and lets the key forward to the broker and nginx only.

`--web-broker-user`, `whadio-prod` by default, must equal the VM's `RABBITMQ_USER`. If it
differs, the GPU host's workers drop every real job as forged. With priority 10 they keep the
queues, so the VM's workers never take over. On the VM, this lists the broker users without
their passwords, and the user tagged `administrator` is the right name:

```bash
sudo -iu deploy sh -c 'cd /opt/whadio && docker compose exec rabbitmq rabbitmqctl list_users'
```

If the name differs, set `RABBITMQ_USER` to it in `/opt/whadio-gpu-host/.env` on the GPU host,
and run `setup.sh update`.

Then install. `--dedicated-wsl-distro` also cuts the distribution off the Windows drives and
programs; leave it out on a native Linux machine or in a distribution that you use yourself:

```bash
sudo infra/gpu-host/setup.sh install --dedicated-wsl-distro
```

`install` checks Docker and Compose, makes Docker start at boot (systemd, or `/etc/wsl.conf` in
WSL without systemd), clones `main` into `/opt/whadio-gpu-host/src`, and uses the NVIDIA files
when Docker can use the GPU. It builds the images, downloads the ASR and Ollama models (several
GB), removes the token from `/opt/whadio-gpu-host/.env`, and starts the services. In WSL, run
`wsl --shutdown` in Windows afterwards and start the distribution again, so that `/etc/wsl.conf`
applies. `~/whadio` is not needed any more.

## Checking it

On the GPU host:

```bash
sudo /opt/whadio-gpu-host/src/infra/gpu-host/setup.sh status
```

Both tunnels must be healthy, and both workers must have a broker connection. The broker itself
has the final word. On the VM, the GPU host's two consumers carry `x-priority` 10, and the VM's
workers are not listed while they stand by:

```bash
sudo -iu deploy sh -c 'cd /opt/whadio && docker compose exec rabbitmq rabbitmqctl list_consumers -p whadio queue_name arguments'
```

## Updating

Every push to `main` deploys the VM by itself; the GPU host follows only when you update it:

```bash
sudo /opt/whadio-gpu-host/src/infra/gpu-host/setup.sh update
```

`--ref` updates to another branch, tag or commit. Update the GPU host after every change to the
job contracts (`src/whadio/contracts/`). Until then its workers take no jobs, and the VM's
workers process them.

To change a setting, such as `WHADIO_NOTES__LLM__MODEL`, edit `/opt/whadio-gpu-host/.env` and
run `update`. To download the ASR models again, for example after a model change, first add
`WHADIO_ASR__DIARIZATION__HF_TOKEN=<token>` to that file.

## Revoking the key

On the VM, this deletes the user `whadio-tunnel` and its key, and ends the open tunnels at once:

```bash
cd /opt/whadio && sudo infra/gpu-host/vm-tunnel.sh remove
```

On the GPU host, `uninstall` stops the services and keeps the key, the settings and the models;
`uninstall --purge` deletes them too. For a new key, delete `/opt/whadio-gpu-host/ssh/id_ed25519*`,
run `init` again and run the printed command on the VM.

## Blackout drill

1. Upload a recording of at least 20 minutes, so that its job runs for a few minutes.
2. On the VM, follow the broker and the standby ASR worker:

   ```bash
   sudo -iu deploy sh -c 'cd /opt/whadio && docker compose logs --follow --since 1m rabbitmq asr-worker'
   ```

3. While the GPU host transcribes, cut its power at the wall. Note the time.
4. RabbitMQ logs "missed heartbeats from client" about 30 seconds later. The standby ASR worker
   must log "Consuming transcription.requests" within about a minute of the cut. The interrupted
   job returns to the queue, and the VM transcribes it on the CPU.
5. Restore the power. The PC starts, logs on, starts the distribution, Docker and the containers.
6. Note when `list_consumers` shows the GPU host's consumers again. The standby worker must log
   "Standing by on transcription.requests", and the meeting must reach "processed" in the web app.
7. Repeat with a recording longer than 40 minutes: the VM must finish it, hours later, not fail it.

## What the isolation covers

The workers and Ollama have no route to the internet, the local network or the host: their
network is internal, so only the broker and nginx answer, through the tunnels. They run read-only,
without capabilities, and keep a recording only in memory while they process it. Nothing of a
meeting stays on the GPU host's disk. A broken-into VM cannot reach the GPU host: the tunnel user
can open forwards only from the GPU host's side, to two ports on the VM's loopback.

The isolation does not cover an escape from a container through a kernel flaw. That lands as root
on the GPU host. In WSL2 every distribution shares one kernel, so it also reaches your other
distributions, and the Windows drives unless the distribution was set up with
`--dedicated-wsl-distro`. A broken-into GPU host can also send results with the workers' broker
users, as any worker can.

## AI Usage

This guide was drafted with Claude Code from the scripts, the Compose files and a test of the
whole connection against a local copy of the VM's sshd and broker.
