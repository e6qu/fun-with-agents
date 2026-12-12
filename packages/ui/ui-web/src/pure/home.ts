// The sessions view (design 32.6), as data: the server's sessions and
// workspaces grouped as the side bar lists them. Each is listed once. Pinned
// comes first: the pinned workspaces, each with its sessions, and the pinned
// sessions, wherever they are. Then the other workspaces with their sessions,
// then the sessions with a sandbox of their own. Sessions are listed most
// recent first.

import { client } from '@fwa/codec';

export interface WorkspaceGroup {
  readonly workspace: client.HomeWorkspace;
  readonly sessions: readonly client.HomeSession[];
}

export interface HomeGroups {
  readonly pinnedWorkspaces: readonly WorkspaceGroup[];
  readonly pinnedSessions: readonly client.HomeSession[];
  readonly workspaces: readonly WorkspaceGroup[];
  readonly sessions: readonly client.HomeSession[];
}

export function homeGroups(home: client.Home): HomeGroups {
  const listed = client.listedSessions(home.sessions);
  const unpinned = listed.filter((entry) => !entry.pinned);
  const inWorkspace = (name: string): readonly client.HomeSession[] => unpinned.filter((entry) => entry.workspace.kind === 'Some' && entry.workspace.value === name);
  const workspaces = home.workspaces.kind === 'Offered' ? [...home.workspaces.workspaces].sort((a, b) => client.byName(a.name, b.name)) : [];
  const known = new Set(workspaces.map((workspace) => workspace.name));
  const group = (workspace: client.HomeWorkspace): WorkspaceGroup => ({ workspace, sessions: inWorkspace(workspace.name) });
  return {
    pinnedWorkspaces: workspaces.filter((workspace) => workspace.pinned).map(group),
    pinnedSessions: listed.filter((entry) => entry.pinned),
    workspaces: workspaces.filter((workspace) => !workspace.pinned).map(group),
    // A session of a workspace this server does not list (its directory is not given) is listed with the others.
    sessions: unpinned.filter((entry) => entry.workspace.kind === 'None' || !known.has(entry.workspace.value)),
  };
}

/**
 * A name for a new session that no session of the home has: `chat-` and one
 * more than the highest number such a name has. The person does not name a new
 * session; its first message titles it in the list.
 */
export function freshSessionName(home: client.Home): string {
  let highest = 0;
  for (const entry of home.sessions) {
    const numbered = /^chat-([1-9][0-9]{0,8})$/.exec(entry.name);
    if (numbered !== null) highest = Math.max(highest, Number(numbered[1]));
  }
  return `chat-${highest + 1}`;
}

/** How long ago `at` was, said briefly: "now", "5 min", "3 h", "2 d", or the date past a week. */
export function formatAgo(at: number, now: number): string {
  const seconds = Math.max(0, Math.round((now - at) / 1000));
  if (seconds < 60) return 'now';
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} h`;
  const days = Math.floor(hours / 24);
  if (days < 7) return `${days} d`;
  return civilDate(at);
}

/** The UTC date of a time, as YYYY-MM-DD, worked out without the host's clock or calendar (Hinnant's days-to-civil). */
function civilDate(at: number): string {
  const z = Math.floor(at / 86_400_000) + 719_468;
  const era = Math.floor(z / 146_097);
  const day = z - era * 146_097;
  const year = Math.floor((day - Math.floor(day / 1_460) + Math.floor(day / 36_524) - Math.floor(day / 146_096)) / 365);
  const ofYear = day - (365 * year + Math.floor(year / 4) - Math.floor(year / 100));
  const mp = Math.floor((5 * ofYear + 2) / 153);
  const date = ofYear - Math.floor((153 * mp + 2) / 5) + 1;
  const month = mp < 10 ? mp + 3 : mp - 9;
  const civilYear = year + era * 400 + (month <= 2 ? 1 : 0);
  return `${String(civilYear).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(date).padStart(2, '0')}`;
}

/** The line under a session's name: when it was last at work, and how it stands when that is not plainly at rest. */
export function sessionMeta(entry: client.HomeSession, now: number): string {
  const parts: string[] = [entry.lastAt.kind === 'Some' ? formatAgo(entry.lastAt.value, now) : 'empty'];
  if (!entry.atRest) parts.push('mid-turn');
  if (entry.open === 'Elsewhere') parts.push('open elsewhere');
  return parts.join(' · ');
}
