// CareConnect — live PBX state mirrored from FreeSWITCH events (registrations, channels).
export const state = {
  connected: false, lastError: null, connectedAt: null, version: null,
  registrations: new Map(), // ext -> Map(contact -> { ua, ip, at, expires, kind })
  channels: new Map(),      // uuid -> { uuid, ext, peer, state, direction, created, answered, cid, dest, other }
};
export const sipOnline = (ext) => (state.registrations.get(String(ext))?.size || 0) > 0;
export const sipDevices = (ext) => [...(state.registrations.get(String(ext))?.values() || [])];
export const channelOfExt = (ext, wantState = 'active') => [...state.channels.values()].find((c) => c.ext === String(ext) && (!wantState || c.state === wantState));
export const ringingFor = (exts) => [...state.channels.values()].find((c) => c.state === 'ringing' && exts.includes(c.ext));
export const extInCall = (ext) => [...state.channels.values()].some((c) => c.ext === String(ext) && c.state !== 'hangup');
