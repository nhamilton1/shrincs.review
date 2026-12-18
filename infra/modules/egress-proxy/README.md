# modules/egress-proxy

The only internet path for the private hosts. There is no NAT gateway (03 §2.1 principle 5; ADR 5002).

A `t4g.nano` (`standard` credits, 8 GiB encrypted gp3, IMDSv2 hop 1, SSM-only role with a custom agent policy instead of `AmazonSSMManagedInstanceCore`, no key pair; it boots after its egress rules and the IGW route and waits up to 10 minutes for internet access before apt) in public subnet 0 with a public IP and the fixed private address `cidrhost(subnet, 10)`. Stock Ubuntu 24.04 arm64; cloud-init installs a pinned `squid` and writes `squid.conf` from `squid.conf.tftpl`. A once-per-instance `policy-rc.d` keeps the package from starting squid with Ubuntu's default config (which answers `403` to every client); runcmd removes it, checks the pinned version and `squid -k parse`, then starts squid, so port 3128 is closed until the allow-list is loaded (ADR 5070). `ssh.socket`/`ssh.service` are masked; `sudo shrincs-check-no-ssh` is the evidence (ADR 5071). `fwupd-refresh.timer`/`fwupd-refresh.service` are masked and disabled (the timer failed 24x/day and its memory spike caused OOM kills on the `t4g.nano`). A `squid.service` drop-in sets `LimitNOFILE=16384` (the distro soft limit of 1024 is too low for client bursts). Port 3128 is open only to the client subnets; squid applies a **per-source** allow-list:

| Source | CONNECT (443) | Plain HTTP (GET/HEAD, 80) |
|---|---|---|
| Orchestrator subnet | exactly the 03 §2.3 C list in [`allowlist-orchestrator.txt`](allowlist-orchestrator.txt) | none |
| API host subnet | [`allowlist-api.txt`](allowlist-api.txt): `api.github.com`, `github.com` (OAuth device/web flow, GraphQL), `secretsmanager`, `ssm`, `ssmmessages`, `ec2messages`, `logs` in us-east-1; plus `lambda.us-east-1.amazonaws.com` while `enable_prelaunch_brokers = true` (broker-webhost) | `ports.ubuntu.com` (apt) |
| Merge-train subnet (only while `enable_merge_train = true`; ADR 5098) | [`allowlist-train.txt`](allowlist-train.txt): `github.com` (git fetch and push of the local mirror), `api.github.com` (GraphQL, REST), `registry.npmjs.org` (`bun install` from `main`'s lockfile, integrity-checked), `shrincs.review` and `staging.shrincs.review` (implementer context index), and in us-east-1 `lambda` (broker-train), `sqs` (train events), `ssm`, `ssmmessages`, `ec2messages`, `logs` | `ports.ubuntu.com` (apt) |

`raw.githubusercontent.com` and `gist.github.com` are allowed for nobody, and `github.com` only for the API host and the merge-train host. With `train_client_cidr = null` the rendered `squid.conf` is byte-for-byte what it was before the train source existed, so turning the train off never rebuilds the proxy. Names are exact (`dstdomain -n`, no leading dot). S3 and DynamoDB never go through the proxy (gateway endpoints; clients set `NO_PROXY`). A change to a list is an infra PR with CODEOWNERS approval; the instance is rebuilt when its user data changes (it is stateless).

Implements: 03 §2.1 principle 5, §2.3 C (Network), §3.2 (egress proxy row). Threats: T-19, T-20, A-01, A-10.

Phase 1 exit test: from each client subnet, allowed names connect and everything else (including `github.com` from the orchestrator) gets `403`. The proxy matches on the CONNECT host and does not inspect TLS.
