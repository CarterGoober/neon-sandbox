/**
 * Lobby poses. Wins already buy guns, so poses cost kills: the thing you do a
 * lot of while losing, and the trophy you can wear in the lobby between duels.
 */
export interface Pose {
  id: string;
  name: string;
  /** Kills needed to wear it. Zero is yours from the first visit. */
  unlockKills: number;
}

export const POSES: readonly Pose[] = [
  { id: 'ready', name: 'READY', unlockKills: 0 },
  { id: 'crossed', name: 'CROSSED', unlockKills: 5 },
  { id: 'salute', name: 'SALUTE', unlockKills: 15 },
  { id: 'flex', name: 'FLEX', unlockKills: 30 },
];

export const DEFAULT_POSE = 'ready';

export function poseById(id: string | null): Pose {
  return POSES.find((pose) => pose.id === id) ?? POSES[0];
}

export function poseUnlocked(pose: Pose, kills: number): boolean {
  return kills >= pose.unlockKills;
}
