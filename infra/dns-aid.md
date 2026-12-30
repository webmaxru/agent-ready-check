# DNS-AID for isainative.dev

The checker scores `discovery.dns-aid` (DNS for AI Discovery, IETF draft
draft-mozleywilliams-dnsop-dnsaid): ServiceMode SVCB/HTTPS records under `_agents.<host>`,
DNSSEC-validated (the AD flag in a DNS-over-HTTPS answer). Our own site currently fails it:
no records under `_agents.isainative.dev`.

This cannot be fixed in this repo: the `isainative.dev` zone is not managed here (Azure only
binds the custom domain; see `infra/main.bicep`), so the records must be added at the DNS
provider that hosts the zone. This file is the exact record set to add there.

## Records to add

```zone
_index._agents.isainative.dev. 3600 IN SVCB 1 isainative.dev. alpn="h2" port=443
_mcp._agents.isainative.dev.   3600 IN SVCB 1 isainative.dev. alpn="h2" port=443
```

- `_index._agents` is the discovery entry point; `_mcp._agents` names the MCP service
  (the endpoint itself stays `https://isainative.dev/mcp`, as in the server card).
- Priority `1` = ServiceMode (priority `0` would be AliasMode and does not count).
- If the provider's UI wants name/type/priority/target/params separately:
  name `_index._agents` (resp. `_mcp._agents`), type `SVCB`, priority `1`,
  target `isainative.dev`, params `alpn="h2" port=443`. DNS-only (not proxied) if the
  provider offers a proxy toggle for the record.
- Do not add a wildcard (`*._agents` or `*.isainative.dev`) to satisfy this: the checker
  probes a random sibling label and fails wildcard-only answers.

## DNSSEC (required to pass, not just warn)

Records without DNSSEC validation only earn a warning ("records not DNSSEC-validated").
Enable DNSSEC signing for the zone at the DNS provider and publish the DS record at the
registrar, then wait for the parent zone to serve it.

## Verify

```sh
curl -s -H 'accept: application/dns-json' \
  'https://cloudflare-dns.com/dns-query?name=_index._agents.isainative.dev&type=SVCB'
# expect: "AD": true and an Answer with type 64 (SVCB), priority 1
```

Then re-scan https://isainative.dev — `discovery.dns-aid` should pass and the Discovery
layer should reach 100. Note the isitagentready-compatible level does not gate on dnsAid,
so this changes the layer score, not the level.
