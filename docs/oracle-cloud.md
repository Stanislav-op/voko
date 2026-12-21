# A free server on Oracle Cloud

Step by step, from a new Oracle Cloud account to a server ready for `SELF_HOSTING.md`. Oracle's
Always Free tier includes Arm servers with 2 CPUs and 12 GB of memory in total, and 200 GB of disk
in total, which is plenty for Voko
([Always Free resources](https://docs.oracle.com/en-us/iaas/Content/FreeTier/resourceref.htm)). Oracle renames buttons now and then; look for the closest match.

## 1. Account

- **Home region:** pick the one nearest you or your callers. It can't be changed later, and free
  servers only run there. The region matters little for call quality: the call audio goes straight
  from the caller's browser to the phone network, not through your server.
- **Pay As You Go (optional):** Menu → Billing & Cost Management → Upgrade and Manage Payment. It
  stays free within the Always Free limits, makes free Arm servers much easier to get, and stops
  Oracle reclaiming a server it thinks is idle. If you upgrade, add a budget with an email alert
  at 1 in your currency (Billing → Budgets). A free account that isn't upgraded can't be charged.

## 2. Create the server

Menu → Compute → Instances → **Create instance**. Leave everything as it is except:

- **Name:** anything, for example `voko`.
- **Image:** Change image → **Ubuntu** → tick the **Canonical Ubuntu 24.04** row itself (not only
  the Ubuntu tile) → Select image.
- **Shape:** Change shape → **Virtual machine** (not bare metal) → **Ampere** →
  **VM.Standard.A1.Flex** → 2 OCPUs, 12 GB memory. It's marked "Always Free-eligible". Don't go
  above that during the free trial: when it ends, Oracle disables and then deletes every Arm
  server of an account that is over the free limit.
- **Capacity type** (advanced options): **On-demand**. Preemptible servers can be stopped at any
  time.
- **Networking:** Create new virtual cloud network. If it offers a choice, a **public** subnet.
  Leave IPv6 off.
- **SSH keys:** Generate a key pair for me → **Download private key**. It's the only way in: keep
  it safe.
- **Boot volume:** Specify a custom size → 200 GB (the free total, counting every server's disk).
  BTCPay Server's Bitcoin and Monero data alone take about 130 GB and keep growing.

The cost estimate shows list prices without the free allowance; within the limits above, nothing
is charged.

**"Out of capacity":** there's no free Arm server in that availability domain right now. Edit
Placement and try each availability domain, then a smaller server (1 OCPU, 6 GB, which also runs
Voko), then again a few hours later. Pay As You Go accounts rarely see this.

## 3. Public IP address

Once the server is **Running**, its details show **Public IPv4 address**. If it shows `-`:

1. Under Quick actions, **Connect public subnet to internet** → Create (it sets up the internet
   gateway and route, if they're missing).
2. Attached VNICs → the primary VNIC → **IPv4 addresses** → the row's ⋮ menu → Edit →
   **Ephemeral public IP** → Update.

The address stays the same until the server is deleted.

## 4. Open ports 80 and 443

Click the server's subnet → Security → the **Default Security List** → Security rules → **Add
Ingress Rules**, all with source CIDR `0.0.0.0/0`:

- TCP, destination port `80`
- TCP, destination port `443`
- UDP, destination port `443` (optional: HTTP/3)

## 5. Domain

Add an **A** record for your domain with the public IP, and another for `www` with the same IP
(later, set `REDIRECT_DOMAINS=www.<your domain>` in `.env`). On Cloudflare, set both to **DNS
only** (grey cloud), not proxied.

## 6. Connect

Mac or Linux:

```bash
chmod 600 ~/Downloads/<key file>.key
ssh -i ~/Downloads/<key file>.key ubuntu@<public IP>
```

Windows (PowerShell):

```powershell
ssh -i $HOME\Downloads\<key file>.key ubuntu@<public IP>
```

Answer `yes` to the fingerprint question the first time.

## 7. Prepare the server

Updates, then the firewall: Oracle's Ubuntu image only lets SSH in. Allow the web ports **before**
installing Docker, so the saved rules don't include Docker's own.

```bash
sudo apt-get update && sudo apt-get -y upgrade
sudo iptables -I INPUT 6 -m state --state NEW -p tcp --dport 80 -j ACCEPT
sudo iptables -I INPUT 6 -m state --state NEW -p tcp --dport 443 -j ACCEPT
sudo iptables -I INPUT 6 -m state --state NEW -p udp --dport 443 -j ACCEPT
sudo netfilter-persistent save
```

Docker, from Docker's own repository (https://docs.docker.com/engine/install/ubuntu/):

```bash
sudo install -m 0755 -d /etc/apt/keyrings
sudo curl -fsSL https://download.docker.com/linux/ubuntu/gpg -o /etc/apt/keyrings/docker.asc
echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/ubuntu $(. /etc/os-release && echo "$VERSION_CODENAME") stable" | sudo tee /etc/apt/sources.list.d/docker.list
sudo apt-get update
sudo apt-get install -y docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin
sudo usermod -aG docker ubuntu
```

Log out and back in (so `docker` works without `sudo`), then get the code:

```bash
git clone <repository URL> voko && cd voko
```

Continue with [Configuration](../SELF_HOSTING.md#configuration) in `SELF_HOSTING.md`.

## 8. Security checklist

Whoever gets into the Oracle account or the server controls everything on it, so:

- **Two-factor login everywhere:** Oracle (your profile → My profile → multi-factor
  authentication, if Oracle hasn't already made you set it up), your domain's DNS provider, Telnyx,
  your payment providers, your code host, and the email account behind them all.
- **SSH key:** give it a passphrase on your own computer, so a stolen file isn't enough:
  `ssh-keygen -p -f ~/Downloads/<key file>.key`. Keep a copy somewhere safe; without it you can't
  get in.
- **No password or root logins:** `sudo sshd -T | grep -E '^(passwordauthentication|permitrootlogin)'`
  should print `passwordauthentication no` and `permitrootlogin no`. Oracle's image allows root
  with a key (`without-password`), and BTCPay Server's setup adds a key for root, so turn it off:
  `printf 'PermitRootLogin no\nPasswordAuthentication no\n' | sudo tee /etc/ssh/sshd_config.d/01-voko.conf`,
  then `sudo sshd -t && sudo systemctl restart ssh`. Check that a new login works before you
  close the current one.
- **Open ports:** the security list from step 4 is the real firewall, because ports that Docker
  publishes bypass the server's own rules. Keep it to 22, 80 and 443.
- **Security updates:** Ubuntu installs them by itself;
  `cat /etc/apt/apt.conf.d/20auto-upgrades` should show both lines set to `"1"`. It skips Docker's
  own packages (`sudo apt upgrade` them monthly) and never reboots: when
  `/var/run/reboot-required` exists, reboot at a quiet hour (`sudo reboot`): a restart ends calls
  in progress.
- **Clock:** `timedatectl` should say `System clock synchronized: yes`.
- **Secrets:** `.env` readable only by you (`chmod 600 .env`), with a copy of it, and above all of
  `SERVER_PEPPER`, in a password manager.
- **Old servers:** when you delete one, tick **Permanently delete the attached boot volume**, or
  its disk, database files included, stays in your account.

## Notes

- Oracle encrypts its disks with its own keys. That protects against a lost disk, not against
  Oracle; the server can't hide what it holds from its host. Check swap with `swapon --show`: if
  it prints anything, turn it off (`sudo swapoff -a` and remove it from `/etc/fstab`).
- Back up off the server (see Backups in `SELF_HOSTING.md`): a free account can be closed or a
  server reclaimed.
