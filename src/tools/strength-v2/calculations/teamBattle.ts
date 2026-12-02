import type { StrengthEnemySettings } from '../types';

/**
 * 疊分樂模擬第三階段：敵人生命／切換與 BOSS 行動規則。
 * 本模組只管理戰鬥規則狀態，不直接修改角色資料或既有計算器。
 */

export type TeamBossAttackTarget = 'all' | 'random' | 1 | 2 | 3;
export type TeamBossAttackKind = 'normal' | 'ultimate';

export interface TeamBossAttackSettings {
  enabled: boolean;
  target: TeamBossAttackTarget;
  /** 只在 target 為 1、2、3 時使用；其餘情況忽略。 */
  specifiedSlot?: 1 | 2 | 3;
  /** 普通攻擊的固定間隔；必殺技不使用此欄位。 */
  intervalSeconds?: number;
  /** 每次 BOSS 行動增加的必殺值；可為小數。 */
  /** 每次受擊增加的角色必殺值；未設定時使用 500。 */
  gaugeGain?: number;
}

export interface TeamBossSettings {
  /** BOSS 屬性；未選擇時以無克制計算。 */
  element?: string | null;
  normalAttack: TeamBossAttackSettings;
  ultimate: TeamBossAttackSettings;
  /** BOSS 必殺值滿值，預設 10000。 */
  ultimateGaugeMaximum?: number;
  /** BOSS 必殺值每秒自然增加量；預設 0。 */
  ultimateGaugePerSecond?: number;
  /** BOSS 必殺值開場初始值；預設 0。 */
  initialUltimateGauge?: number;
}

export interface TeamBossRuntime {
  ultimateGauge: number;
  lastGaugeUpdateTime: number;
  nextNormalAttackTime: number | null;
  ultimateReady: boolean;
}

export interface TeamBossActionRecord {
  kind: TeamBossAttackKind;
  time: number;
  targetSlots: number[];
  gaugeBefore: number;
  gaugeAfter: number;
  gaugeGrantedToCharacters: Array<{ slot: number; amount: number }>;
}

export interface TeamEnemyRuntime {
  settings: StrengthEnemySettings;
  remainingHp: number | null;
  defeated: boolean;
}

export interface TeamEnemyDamageRecord {
  enemyId: string;
  enemyName: string;
  requestedDamage: number;
  effectiveDamage: number;
  remainingHp: number | null;
  defeated: boolean;
  nextTargetId: string | null;
}

export type TeamOpeningEffectAttribute =
  | 'physicalAttack'
  | 'magicAttack'
  | 'physicalDefense'
  | 'magicDefense'
  | 'speed';

export type TeamOpeningEffectDirection = 'up' | 'down';
export type TeamOpeningEffectMagnitude = 'small' | 'medium' | 'large';

export interface TeamEnemyOpeningEffect {
  id: string;
  attribute: TeamOpeningEffectAttribute;
  direction: TeamOpeningEffectDirection;
  magnitude: TeamOpeningEffectMagnitude;
  durationSeconds: number;
  enabled: boolean;
}

export interface TeamEnemyOpeningEffectState extends TeamEnemyOpeningEffect {
  startsAt: number;
  expiresAt: number;
}

export interface TeamEnemyBattleState {
  enemies: TeamEnemyRuntime[];
  currentTargetIndex: number;
  totalEffectiveDamage: number;
  damageRecords: TeamEnemyDamageRecord[];
}

const EPSILON = 1e-8;

export function createTeamEnemyBattleState(
  enemies: StrengthEnemySettings[],
): TeamEnemyBattleState {
  return {
    enemies: enemies.map((settings) => ({
      settings,
      remainingHp: settings.maxHp === null ? null : Math.max(0, settings.maxHp),
      defeated: settings.maxHp !== null && settings.maxHp <= 0,
    })),
    currentTargetIndex: 0,
    totalEffectiveDamage: 0,
    damageRecords: [],
  };
}

/** 取得目前存活且尚未被擊倒的第一個目標。 */
export function getCurrentTeamEnemy(
  state: TeamEnemyBattleState,
): TeamEnemyRuntime | null {
  for (let index = Math.max(0, state.currentTargetIndex); index < state.enemies.length; index += 1) {
    const enemy = state.enemies[index];
    if (!enemy.defeated) return enemy;
  }
  return null;
}

/**
 * 將單次傷害套用至目前目標。
 * 小怪傷害最多扣到剩餘 HP，溢傷不計；無限 HP 的 BOSS 則完整計入。
 * 呼叫端每次行動前重新取得目標，因此前一筆已排定的行動不會被取消。
 */
export function applyTeamEnemyDamage(
  state: TeamEnemyBattleState,
  damage: number,
): TeamEnemyDamageRecord | null {
  const target = getCurrentTeamEnemy(state);
  if (!target) return null;

  const requestedDamage = Number.isFinite(damage) ? Math.max(0, damage) : 0;
  const effectiveDamage = target.remainingHp === null
    ? requestedDamage
    : Math.min(requestedDamage, Math.max(0, target.remainingHp));

  if (target.remainingHp !== null) {
    target.remainingHp = Math.max(0, target.remainingHp - effectiveDamage);
    target.defeated = target.remainingHp <= EPSILON;
  }

  state.totalEffectiveDamage += effectiveDamage;

  if (target.defeated) {
    const nextIndex = state.enemies.findIndex((enemy, index) => index > state.currentTargetIndex && !enemy.defeated);
    state.currentTargetIndex = nextIndex >= 0 ? nextIndex : state.enemies.length;
  }

  const nextTarget = getCurrentTeamEnemy(state);
  const record: TeamEnemyDamageRecord = {
    enemyId: target.settings.id,
    enemyName: target.settings.name,
    requestedDamage,
    effectiveDamage,
    remainingHp: target.remainingHp,
    defeated: target.defeated,
    nextTargetId: nextTarget?.settings.id ?? null,
  };
  state.damageRecords.push(record);
  return record;
}

export function createTeamBossRuntime(
  settings: TeamBossSettings,
): TeamBossRuntime {
  const maximum = Math.max(1, settings.ultimateGaugeMaximum ?? 10000);
  const initial = Math.max(0, Math.min(maximum, settings.initialUltimateGauge ?? 0));
  const interval = settings.normalAttack.enabled
    ? Math.max(0, settings.normalAttack.intervalSeconds ?? 0)
    : 0;
  return {
    ultimateGauge: initial,
    lastGaugeUpdateTime: 0,
    nextNormalAttackTime: interval > 0 ? interval : null,
    ultimateReady: initial >= maximum - EPSILON,
  };
}

/** 更新 BOSS 自然累積的必殺值；不會自行觸發行動。 */
export function updateTeamBossGauge(
  runtime: TeamBossRuntime,
  settings: TeamBossSettings,
  time: number,
): TeamBossRuntime {
  const maximum = Math.max(1, settings.ultimateGaugeMaximum ?? 10000);
  const nextTime = Math.max(runtime.lastGaugeUpdateTime, time);
  const elapsed = nextTime - runtime.lastGaugeUpdateTime;
  const perSecond = Math.max(0, settings.ultimateGaugePerSecond ?? 0);
  runtime.ultimateGauge = Math.min(maximum, runtime.ultimateGauge + elapsed * perSecond);
  runtime.lastGaugeUpdateTime = nextTime;
  runtime.ultimateReady = runtime.ultimateGauge >= maximum - EPSILON;
  return runtime;
}

/**
 * 取得指定 BOSS 行動的受擊角色位置。
 * random 由呼叫端提供亂數來源，方便測試及重現模擬結果。
 */
export function resolveTeamBossTargets(
  attack: TeamBossAttackSettings,
  random: () => number = Math.random,
): number[] {
  if (!attack.enabled) return [];
  if (attack.target === 'all') return [0, 1, 2];
  if (attack.target === 'random') {
    const index = Math.min(2, Math.max(0, Math.floor(random() * 3)));
    return [index];
  }
  const slot = attack.target === 1 || attack.target === 2 || attack.target === 3
    ? attack.target
    : attack.specifiedSlot;
  return slot ? [slot - 1] : [];
}

/**
 * 執行 BOSS 的一次行動並記錄我方必殺值回饋。
 * 角色必殺值回饋量由受擊次數乘上 gaugeGain 決定；此函式不改動角色排程器，
 * 呼叫端需將回饋量加到相對應角色，並遵守「BOSS 行動完成後才可再行動」規則。
 */
export function resolveTeamBossAction(
  kind: TeamBossAttackKind,
  time: number,
  settings: TeamBossSettings,
  runtime: TeamBossRuntime,
  random: () => number = Math.random,
): TeamBossActionRecord | null {
  const attack = kind === 'normal' ? settings.normalAttack : settings.ultimate;
  if (!attack.enabled) return null;

  updateTeamBossGauge(runtime, settings, time);
  const maximum = Math.max(1, settings.ultimateGaugeMaximum ?? 10000);
  const gaugeBefore = runtime.ultimateGauge;
  if (kind === 'ultimate' && gaugeBefore < maximum - EPSILON) return null;

  const targetSlots = resolveTeamBossTargets(attack, random);
  const gaugeGrantedToCharacters = targetSlots.map((slot) => ({
    slot,
    amount: 500,
  }));

  if (kind === 'ultimate') {
    runtime.ultimateGauge = 0;
    runtime.ultimateReady = false;
  }

  if (kind === 'normal' && attack.intervalSeconds !== undefined && attack.intervalSeconds > 0) {
    runtime.nextNormalAttackTime = time + attack.intervalSeconds;
  }

  return {
    kind,
    time,
    targetSlots,
    gaugeBefore,
    gaugeAfter: runtime.ultimateGauge,
    gaugeGrantedToCharacters,
  };
}


/**
 * 依照「BOSS 必殺值滿時，下一次 BOSS 行動必定施放必殺技」選擇行動。
 * 若必殺值未滿，才執行普通攻擊。呼叫端應在 BOSS 行動時間點呼叫此函式。
 */
export function resolveNextTeamBossAction(
  time: number,
  settings: TeamBossSettings,
  runtime: TeamBossRuntime,
  random: () => number = Math.random,
): TeamBossActionRecord | null {
  updateTeamBossGauge(runtime, settings, time);
  const maximum = Math.max(1, settings.ultimateGaugeMaximum ?? 10000);
  if (runtime.ultimateGauge >= maximum - EPSILON && settings.ultimate.enabled) {
    return resolveTeamBossAction('ultimate', time, settings, runtime, random);
  }
  return resolveTeamBossAction('normal', time, settings, runtime, random);
}

/** 第三波開場效果資料：只在開場套用一次，依各列獨立到期。 */
export function createTeamEnemyOpeningEffects(
  effects: TeamEnemyOpeningEffect[],
  startTime = 0,
): TeamEnemyOpeningEffectState[] {
  return effects
    .filter((effect) => effect.enabled && Number.isFinite(effect.durationSeconds) && effect.durationSeconds > 0)
    .map((effect) => ({
      ...effect,
      startsAt: startTime,
      expiresAt: startTime + effect.durationSeconds,
    }));
}

export function getActiveTeamEnemyOpeningEffects(
  effects: TeamEnemyOpeningEffectState[],
  time: number,
): TeamEnemyOpeningEffectState[] {
  return effects.filter((effect) => effect.startsAt <= time + EPSILON && effect.expiresAt + EPSILON >= time);
}
