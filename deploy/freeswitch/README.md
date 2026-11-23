# FreeSWITCH gateway for CareConnect

CareConnect stays the brain and the interface. FreeSWITCH does SIP, RTP, codecs, T.38 fax, conferencing and
valet parking. They talk two ways:

| Direction | Channel | Purpose |
|---|---|---|
| FreeSWITCH → CareConnect | `mod_xml_curl` → `POST /fs/xml?secret=…` | SIP/Verto user directory, SIP profiles + trunks (`sofia.conf`), `verto.conf`, `acl.conf`, and a **fresh dialplan for every call** (IVR, queues, forwarding, voicemail, on-call, monitoring, PIN, outbound routes, emergency) |
| CareConnect → FreeSWITCH | Event Socket (port 8021) | Registrations, live channels, trunk state, call records, queue answer (`originate … &intercept`), click-to-call/CTI, transfers, recordings, voicemail & fax hand-off |

## Steps
1. Install FreeSWITCH 1.10+ on the Linux PBX host (SignalWire packages or the Docker image in `docker-compose.yml`).
2. Copy `autoload_configs/*` into `/etc/freeswitch/autoload_configs/`; put the `careconnect` list from `acl_careconnect.xml` into `acl.conf.xml`.
3. In `xml_curl.conf.xml` set the CareConnect host and the secret shown in **CareConnect → PBX & routing → Gateway**.
4. Set a strong Event Socket password in `event_socket.conf.xml` and the same in CareConnect.
5. Shared media: mount CareConnect's `data/` folder at the same path on the FreeSWITCH host (or set *Shared media path*) so voicemail, recordings and faxes written by FreeSWITCH appear in CareConnect.
6. WebRTC (Verto): provide `/etc/freeswitch/tls/wss.pem` (cert + key) from the hospital CA and set *Verto WebSocket URL* (e.g. `wss://pbx.ramosgeneral.local:8082`).
7. In CareConnect switch **Media mode → FreeSWITCH gateway**, add SIP trunks and outbound routes, click **Push trunks to FreeSWITCH**.
8. Point IP phones at the provisioning URL (DHCP option 66) shown under **IP phones**.

## Ports
SIP 5060/5061 (internal, TLS) · 5080 (trunks) · RTP 16384–32768/udp · Verto 8082/wss · ESL 8021 (CareConnect only) · CareConnect 8443/https.

## Verification checklist
- `fs_cli -x "sofia status"` shows profiles `internal` and `external` and gateways `trunk_N` (REGED).
- CareConnect → System → System health shows *PBX online*.
- A desk phone registers (PBX tab → Registrations) and dialing `1411` rings the browser softphone of that user.
- Inbound DID test reaches the IVR; pressing 2 queues the caller; an agent answers from Contact Center.
