// Bound the number of preview VMs started by this process, including pending starts.
export function canStartPreview(sessions, current, now=Date.now(), max=3) {
  let active=0;
  for (const session of sessions.values()) {
    if (session===current) continue;
    if (session.remoteStarting || session.remotePreview?.expiresAt > now) active++;
  }
  return active < max;
}
