# CareConnect — Hospital Unified Communications & Operations Platform

Built for **Ramos General Hospital**. CareConnect covers every capability in the Yeastar P-Series feature sheet from the
project proposal, and adds the hospital workflows a generic PBX lacks: emergency codes, nurse call with escalation,
on-call routing, clinical messaging, HL7 patient context and telemedicine.

**Architecture: CareConnect (JavaScript) is the brain and the interface; FreeSWITCH is the SIP and media engine.**
The whole application uses only Node.js built-ins (`http`, `crypto`, `net`, `dgram`, `node:sqlite`) and vanilla browser
JavaScript, with **zero npm dependencies**. Every protocol (SMTP, LDAP, SNMP, AMI, HL7, FreeSWITCH ESL, Verto, Web Push)
is implemented in-house.

---

## Quick start

```bash
cd careconnect
~/.local/node/bin/node server/index.js      # Node 22.13+ (v26 LTS installed at ~/.local/node)
```

Open <http://localhost:8080>. Every demo account uses the password **`CareConnect#2026`**: `admin`, `operator1`, `dr.tan`,
`n.aquino`, `n.ramirez`, `a.lopez` and more (see *Directory*). To test two people on one machine, use
`http://localhost:8080` in one tab and `http://127.0.0.1:8080` in another.

### Tests (server must be running)

```bash
~/.local/node/bin/node test/smoke.mjs   # 51 checks — core: auth, codes, nurse call, queues, calls, messaging
~/.local/node/bin/node test/v2.mjs      # 67 checks — Phase 2–5: call features, routing, security, FreeSWITCH XML,
                                        #   ESL (mock), SMTP (mock), LDAP, SNMP, AMI, HL7, webhooks, provisioning
```

### Media modes (Admin → PBX & routing → Gateway)

| Mode | What runs | Use |
|---|---|---|
| **Browser P2P** (default) | WebRTC audio directly between CareConnect consoles | Internal calling with no PBX server; demos |
| **FreeSWITCH gateway** | Browsers register to FreeSWITCH (Verto). CareConnect serves the user directory, SIP config and **a dialplan for every call** over `mod_xml_curl`, and controls calls over the Event Socket | Production: SIP trunks, DID/DOD, IP phones, fax, large conferences |

Setup guide: [`deploy/freeswitch/README.md`](deploy/freeswitch/README.md) (config files, `docker-compose.yml`, systemd unit).

---

## Proposal coverage — Yeastar feature sheet → CareConnect

✅ built and tested · 🟢 built, needs the FreeSWITCH host or a 3rd-party account to verify end-to-end · ⚙️ partial (see notes)

### Telephony
| Feature | Status | How |
|---|---|---|
| Call routing, IVR (multi-level, dial-by-name, direct ext), queues, priority queue, ring groups (ring-all / sequential / random) | ✅ | Dial plan + IVR v2 + queues |
| Queue call logs & missed-call disposition | ✅ | Abandoned/requested callers → **Callbacks** with outcome |
| Call forwarding (always / busy / no-answer / unavailable) | ✅ | My settings |
| Call monitoring — listen / whisper / barge-in | ✅ | `*90/*91/*92+ext`, switch modes live |
| Call parking & pickup (group `*8`, directed `**ext`) | ✅ | Slots 7001–7009 |
| Transfer — blind & attended | ✅ | Consult → Complete |
| Call waiting, call flip/switch to another device | ✅ | Multi-line softphone; "Move my call to this device" |
| Paging & intercom | ✅ | Overhead TTS paging; `*5+ext` auto-answer |
| Conference rooms | ✅ | 7500–7599, PIN + moderator PIN, mute/kick, recording |
| CDR & reports, dial by name, caller ID, DND | ✅ | Reports + CSV export |
| AutoCLIP, CID/DID-based routing, DNIS | ✅ | Inbound routes (DID/CID patterns, hours, holiday), DNIS label to agent |
| DID / DOD, outbound caller ID | 🟢 | Inbound/outbound routes, SIP trunks (FreeSWITCH) |

### Business
| Feature | Status | How |
|---|---|---|
| Operator panel, BLF (live presence) | ✅ | BLF keys also provisioned to Yealink phones |
| Call recording (policy / on-demand, consent indicator) | ✅ | Recordings page, audited playback, retention |
| Call accounting | ✅ | Rate table by prefix → cost per outbound CDR |
| Allow/block list, PIN list, speed dial | ✅ | |
| Business hours & holidays (PH holidays seeded) | ✅ | Time conditions on inbound routes |
| Busy camp-on, Boss–Secretary, distinctive ringtones | ✅ | |
| Custom prompts, music on hold, MOH playlist & streaming | ✅ | Upload audio / TTS prompts / stream URL |
| Voicemail, group voicemail, voicemail-to-email, announcement-only | ✅ | `*97`, department mailboxes |
| Emergency number & emergency notifications | ✅ | 911/117 always allowed + alert to Security/Switchboard; Codes module |
| SIP forking, IP-phone concurrent registrations | ✅ / 🟢 | All devices ring; desk phones via FreeSWITCH |
| LDAP server | ✅ | LDAP phonebook for IP phones |
| T.38 fax, fax-to-email | 🟢 | FreeSWITCH `rxfax/txfax` (TIFF documents) |

### Administration & security
| Feature | Status | How |
|---|---|---|
| Web portal, roles & permissions, departments, operation & event logs | ✅ | |
| Bulk import/export (users, phonebook) | ✅ | CSV with dry-run validation |
| System performance dashboard | ✅ | CPU, memory, event-loop, disk, PBX, trunks |
| Backup & restore, network drive, remote archiving | ✅ | Daily VACUUM backup, NAS copy, retention |
| Troubleshooting | ✅ | Ping, port test, WebRTC/TURN test, server log, FreeSWITCH console & SIP trace |
| Built-in SMTP | ✅ | STARTTLS/TLS, AUTH, attachments |
| AMI | ✅ | Asterisk-Manager-compatible TCP interface |
| SNMP | ✅ | v1/v2c GET/GETNEXT/GETBULK |
| API | ✅ | REST + API keys (scopes, IP allow-list) + OpenAPI + event stream + JS SDK |
| Phone auto-provisioning | ✅ ⚙️ | Yealink, Fanvil and Grandstream accounts; BLF keys on Yealink |
| SRTP & TLS, certificates | ✅ | HTTPS, WebRTC DTLS-SRTP, SIP TLS profile |
| Auto & static defense, global anti-hacking blocklist, country IP filtering | ✅ | Auto-block, blocklist URL, GeoIP CSV |
| Password policy, 2FA, outbound call frequency limits | ✅ | TOTP, lockout, expiry, per-user limits |

### Unified communications
| Feature | Status | How |
|---|---|---|
| Web client, custom presence, team chat, call center | ✅ | |
| Mobile & desktop client | ✅ ⚙️ | Installable app (desktop/Android/iOS) with push alerts; not app-store native |
| Chrome extension | ✅ | `extension/`: click-to-call on any page |
| CTI desk-phone control | 🟢 | Click-to-call rings the desk phone first; hold/transfer/hangup via FreeSWITCH |
| Remote access / remote SIP | ✅ | TURN REST credentials, public host/NAT settings |
| Contacts & phonebooks | ✅ | Shared + personal; pushed to phones (XML + LDAP) |
| Audio & video conferencing | ✅ | Mesh WebRTC with screen share; FreeSWITCH `mod_conference` for big rooms |
| Omnichannel (SMS, Viber, Messenger) | 🟢 | Unified inbox; Semaphore/Twilio/HTTP SMS |
| Integrations — CRM/helpdesk, Microsoft 365, Active Directory | ✅ / 🟢 | Signed webhooks + screen-pop; Entra ID SSO + Teams alerts; AD sign-in & sync |
| Hotel PMS → **hospital equivalent** | ✅ | HL7 v2 ADT (MLLP + HTTP) and FHIR R4 lookup |
| Open APIs & SDKs | ✅ | OpenAPI 3, `/sdk/careconnect-sdk.js` |

### Beyond Yeastar (hospital-specific)
TV wallboard for nurse stations and the switchboard · video and screen share in calls · emergency codes with responder tracking · nurse call with timed escalation and bedside tablets · schedule-driven on-call
routing (`8+dept`) · STAT messages that require acknowledgement · telemedicine with one-time patient links (no app) ·
patient context from HL7 on nurse calls and caller lookup · clinical KPIs · audit trail aligned with RA 10173.

---

## Not yet verified (needs the hospital environment)

- **FreeSWITCH end-to-end.** The generated directory, dialplan and SIP config and the ESL client are tested against a
  mock. Real SIP trunk calls, desk-phone registration, T.38 fax and Verto audio still need a FreeSWITCH host.
- **Third-party accounts.** SMS (Semaphore/Twilio), Viber, Messenger, Entra ID, Teams, FHIR and AD need real credentials.
- **Known limits.** Video in one-to-one calls works between CareConnect consoles. Calls through the FreeSWITCH gateway
  (Verto) are audio-only; use a conference room for video there. Mesh conferences suit about 8 people; larger rooms
  should use FreeSWITCH. Grandstream BLF keys are not provisioned. Fax sending needs TIFF input. Holy Week and National
  Heroes Day are computed automatically; Eid holidays are proclaimed yearly and must be added by hand.
- **Server installer.** `deploy/install-server.sh` passes a syntax check but has not yet run on a Debian 12 server.

## Installing on the hospital server (production)

**Target:** a dedicated **Debian 12** server or VM in the hospital server room. SignalWire's official FreeSWITCH packages
are published for Debian only. Suggested size for about 300 extensions and 30 concurrent calls: 4 vCPU, 8 GB RAM,
120 GB SSD, on a UPS, with a static LAN IP.

```bash
bash deploy/package.sh                       # on this Mac → dist/careconnect-<date>.tar.gz + install-server.sh
scp dist/* it-admin@<server>:/tmp/           # copy both files to the server
sudo bash /tmp/install-server.sh /tmp/careconnect-<date>.tar.gz
```

The installer asks for a free **SignalWire Personal Access Token** (create one at signalwire.com). It then installs:
- FreeSWITCH from the official packages
- Node.js LTS (checksum-verified)
- CareConnect in **production mode**: no demo staff or history, and a single `admin` account with a generated
  password that must be changed at first sign-in
- TLS (self-signed until you supply the hospital CA certificate) and systemd services

It wires FreeSWITCH to CareConnect: config and routing over `mod_xml_curl`, call control over the Event Socket
(localhost only). It also removes FreeSWITCH's default SIP password, opens firewall ports and runs health checks.
It is safe to re-run, for example to install a new release or certificate.

## Layout

```
server/  index.js http.js api.js security.js telephony.js features.js features-api.js services.js engine.js
         ops.js events.js integrations.js webpush.js openapi.js mailer.js ldap.js snmp.js ami.js ber.js cti.js
         pbx/ freeswitch.js esl.js state.js provision.js      seed.js seed2.js db.js reports.js constants.js
public/  index.html bedside.html meet.html sw.js manifest.webmanifest  js/ (app, core, views, views2, admin,
         phone, conference, verto, meet, bedside)  sdk/careconnect-sdk.js
extension/  Chrome click-to-call (MV3)      deploy/  freeswitch kit + systemd      test/  smoke.mjs v2.mjs
```

LAN deployment needs HTTPS for microphone and camera access:
`HOST=0.0.0.0 PORT=8443 TLS_CERT=… TLS_KEY=… node server/index.js` (see `deploy/systemd/careconnect.service`).
