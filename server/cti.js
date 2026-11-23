// CareConnect — CTI: click-to-call and desk-phone control (CRM, Chrome extension, AMI, SDK all funnel here)
import { getSetting, audit } from './db.js';
import { bus } from './bus.js';
import { state, channelOfExt } from './pbx/state.js';

export async function clickToCall(user, number, { by = null } = {}) {
  const to = String(number || '').replace(/[^0-9+*#]/g, '');
  if (!to) throw { status: 400, message: 'Number required.' };
  audit((by || user).id, 'cti.click_to_call', `${user.ext} → ${to}`);
  if (getSetting('media_mode') === 'freeswitch' && state.connected) {
    const fs = await import('./pbx/freeswitch.js');
    return fs.originateClickToCall(user, to); // desk phone / softphone rings (auto-answer) then dials out
  }
  if (!bus.isOnline(user.id)) throw { status: 409, message: `${user.name} has no CareConnect softphone open.` };
  bus.publish('dial', { to, by: by && by.id !== user.id ? by.name : null }, [user.id]);
  return { id: `p2p-${Date.now()}`, delivered: 'softphone' };
}

/** Control the user's live desk-phone call through FreeSWITCH (hangup / hold / unhold / transfer). */
export async function ctiControl(user, action, arg) {
  if (getSetting('media_mode') !== 'freeswitch' || !state.connected) throw { status: 409, message: 'Desk-phone control needs the FreeSWITCH gateway.' };
  const ch = channelOfExt(user.ext) || channelOfExt(user.ext, null);
  if (!ch) throw { status: 404, message: 'You have no active desk-phone call.' };
  const fs = await import('./pbx/freeswitch.js');
  const peer = ch.other || ch.uuid;
  audit(user.id, `cti.${action}`, arg || '');
  if (action === 'hangup') return fs.hangupUuid(ch.uuid);
  if (action === 'hold') return fs.holdUuid(peer);
  if (action === 'unhold') return fs.holdUuid(peer, true);
  if (action === 'transfer') return fs.transferUuid(peer, arg);
  throw { status: 400, message: 'Unknown action.' };
}
