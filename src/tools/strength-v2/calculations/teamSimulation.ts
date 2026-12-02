import { ACTION_GAUGE_SPEED_CONSTANT } from "./ranking";
import {
  createInitialTeamCombatSharedState,
  createTeamMemberScheduleInput,
  getTeamCombatActionOptions,
  getTeamElementRelation,
  type TeamCombatContext,
  type TeamCombatSharedState,
  type TeamCombatActionOption,
} from "./teamCombat";
import {
  applyTeamEnemyDamage,
  createTeamBossRuntime,
  createTeamEnemyBattleState,
  getCurrentTeamEnemy,
  resolveNextTeamBossAction,
  type TeamBossActionRecord,
  type TeamBossRuntime,
  type TeamBossSettings,
  type TeamEnemyBattleState,
  type TeamEnemyDamageRecord,
  type TeamEnemyOpeningEffect,
} from "./teamBattle";
import type { TeamMemberScheduleInput, TeamSkillKey } from "./teamSchedule";
import type { EngineEffect } from "../../../engine/types/effect";
import {
  applyEffectsAtCast,
  getActiveEffectsAtTime,
  getEffectTimelineGroupKey,
  type TimedEffect,
} from "./effectTimeline";
import { getSkillEffectsWithTalent } from "./effects";

const EPSILON = 1e-8;
const MAX_ULTIMATE_GAUGE = 10000;

export interface TeamSupportRequirement {
  characterId: string;
  /** 是否啟用一、二技能回血分類的最低施放次數要求。 */
  minimumHealingCastsEnabled?: boolean;
  /** 該角色至少要施放的單體回血／全體回血技能次數。 */
  minimumHealingCasts?: number;
}

export type TeamSupportKind = "healing";

export interface TeamActiveEffectLogEntry {
  effectId: string;
  effectKey: string;
  name: string;
  action: EngineEffect["action"];
  category: EngineEffect["category"];
  attribute: string;
  magnitude: string;
  value: string;
  targetSide: EngineEffect["targetSide"];
  range: EngineEffect["range"];
  targetEnemyId: string | null;
  startedAt: number;
  expiresAt: number | null;
  /** 實際結束時間；若提前被覆蓋／清除，會早於 expiresAt。 */
  endedAt: number | null;
  /** overwritten=被新效果刷新／覆蓋；cleansed=被清除；expired=自然到期；battleEnd=戰鬥結束仍有效。 */
  endReason: "overwritten" | "cleansed" | "expired" | "battleEnd" | null;
  endedByCharacterId: string | null;
  endedByCharacterName: string | null;
  endedBySkillKey: TeamSkillKey | null;
  remainingSeconds: number | null;
  /** 最近一次施放／刷新持續時間的角色。 */
  sourceCharacterId: string | null;
  sourceCharacterName: string | null;
  sourceSkillKey: TeamSkillKey | null;
  /** 目前保留的最高幅度由哪名角色提供。 */
  magnitudeSourceCharacterId: string | null;
  magnitudeSourceCharacterName: string | null;
  magnitudeSourceSkillKey: TeamSkillKey | null;
}

export interface TeamDecisionChoice {
  slot: number;
  skillKey: TeamSkillKey;
}

export interface TeamDecisionOption extends TeamDecisionChoice {
  damage: number;
  helpsMeetHealingMinimum: boolean;
  /** 此技能是否帶有值得維持覆蓋的增益／減益效果。 */
  hasBeneficialEffect: boolean;
  freshEffectCount: number;
  effectValue: number;
  enemyDebuffMagnitude: number;
  enemyDebuffDuration: number;
}

export interface TeamDecisionPoint {
  time: number;
  options: TeamDecisionOption[];
  selected: TeamDecisionChoice;
}

export interface TeamOptimizationSummary {
  strategy: "beam-search";
  simulations: number;
  beamWidth: number;
  coverageAware: boolean;
}

export interface TeamSimulationInput extends TeamCombatContext {
  /** 第三波模擬秒數。 */
  durationSeconds: number;
  boss: TeamBossSettings;
  /** 可選：指定三個位置的開場必殺值，未提供時沿用隊員設定。 */
  initialCharacterGauges?: number[];
  /** 指定亂數來源可重現 BOSS 隨機單體目標。 */
  random?: () => number;
  /** 前兩波全滅固定加分。 */
  previousWavesScore?: number;
  /** 各角色的強制輔助技能最低施放次數。 */
  supportRequirements?: TeamSupportRequirement[];
  /** 第三波開始時，各敵人各自套用一次的開場效果。 */
  enemyOpeningEffects?: Array<{
    enemyId: string;
    effects: TeamEnemyOpeningEffect[];
  }>;
  /** @internal 由最佳化器重播指定的決策前綴。 */
  decisionSequence?: TeamDecisionChoice[];
  /** @internal 僅供最佳化器收集分歧點。 */
  collectDecisionPoints?: boolean;
}

export interface TeamSimulationActionRecord {
  type: "character";
  time: number;
  slot: number;
  characterId: string;
  characterName: string;
  skillKey: TeamSkillKey;
  requestedDamage: number;
  effectiveDamage: number;
  enemyId: string | null;
  enemyName: string | null;
  ultimateGaugeBefore: number;
  ultimateGaugeAfter: number;
  /** 角色實際速度，用於核對不同角色的行動間隔。 */
  characterSpeed: number;
  /** 必殺值已滿但本次沒有選擇必殺技時，記錄排程原因。 */
  ultimateDecisionNote: string | null;
  healing: number;
  appliedEffects: TeamCombatActionOption["appliedEffects"];
  supportKind: TeamSupportKind | null;
  /** 施放技能後仍有效的增益／減益，供點選戰鬥紀錄檢視。 */
  activeEffects: TeamActiveEffectLogEntry[];
}

export interface TeamSimulationBossRecord extends TeamBossActionRecord {
  type: "boss";
}

export type TeamSimulationLogEntry =
  | TeamSimulationActionRecord
  | TeamSimulationBossRecord;

export interface TeamSimulationResult {
  actions: TeamSimulationActionRecord[];
  /** 依實際發生順序合併角色施放與 BOSS 行動的完整戰鬥紀錄。 */
  battleLog: TeamSimulationLogEntry[];
  bossActions: TeamSimulationBossRecord[];
  enemyDamageRecords: TeamEnemyDamageRecord[];
  enemyState: TeamEnemyBattleState;
  bossRuntime: TeamBossRuntime;
  finalSharedState: TeamCombatSharedState;
  totalDamage: number;
  totalHealing: number;
  previousWavesScore: number;
  scoreMultiplier: number;
  remainingSeconds: number;
  finalScore: number;
  /** 各角色實際施放的回血分類技能次數（只計一、二技能，不含必殺技）。 */
  supportCastCounts: Record<string, { healing: number }>;
  /** 全部時間軸效果紀錄，包含施放來源及到期時間。 */
  effectTimeline: TeamActiveEffectLogEntry[];
  /** 各角色傷害統計。 */
  characterDamage: Array<{
    characterId: string;
    characterName: string;
    slot: number;
    damage: number;
    casts: number;
  }>;
  /** 各角色各技能實際施放次數。 */
  skillCastCounts: Record<string, Record<TeamSkillKey, number>>;
  warnings: string[];
  /** 僅供內部搜尋使用；最終結果會移除此欄位。 */
  decisionPoints?: TeamDecisionPoint[];
  optimizationSummary?: TeamOptimizationSummary;
}

interface MemberRuntime {
  actionPoints: 0 | 1 | 2;
  initialActionPending: boolean;
  /** 已累積的行動槽進度；速度效果變化時保留既有進度。 */
  actionGaugeProgress: number;
  lastGaugeUpdateTime: number;
  ultimateGauge: number;
  lastSkill1Cast: number | null;
  lastSkill2Cast: number | null;
  postBossUltimatePending: boolean;
}

function isHealingSkillOption(
  character: TeamCombatContext["configs"][string]["character"] | undefined,
  skillKey: TeamSkillKey,
): boolean {
  if (!character || (skillKey !== "skill1" && skillKey !== "skill2")) {
    return false;
  }
  const skillType = character[skillKey].type?.trim();
  return skillType === "單體回血" || skillType === "全體回血";
}

function getSupportKind(
  character: TeamCombatContext["configs"][string]["character"] | undefined,
  skillKey: TeamSkillKey,
): TeamSupportKind | null {
  return isHealingSkillOption(character, skillKey) ? "healing" : null;
}

function isStatusDownClear(effect: EngineEffect): boolean {
  const text = `${effect.attribute} ${effect.originalText}`;
  return (
    effect.action === "clear" &&
    ((effect.category === "special" &&
      /狀態下降|減益|弱化|負面狀態/.test(text)) ||
      /攻擊力下降|物攻下降|魔攻下降|防禦力下降|物防下降|魔防下降|速度下降|狀態下降|減益狀態|負面狀態/.test(
        text,
      ))
  );
}

/** 將技能「增加／減少必殺值」效果換算成必殺槽數值；機率效果採期望值計入。 */
function getUltimateGaugeEffectDelta(
  effect: EngineEffect,
  receiverMultiplier: number,
): number | null {
  if (
    effect.category !== "ultimateGauge" ||
    (effect.action !== "increase" && effect.action !== "decrease")
  ) {
    return 0;
  }
  const valueMatch = effect.value.match(/-?\d+(?:\.\d+)?/);
  if (!valueMatch) return null;
  const percent = Number(valueMatch[0]);
  if (!Number.isFinite(percent)) return null;
  let chance = 1;
  if (effect.chance.trim()) {
    const chanceMatch = effect.chance.match(/\d+(?:\.\d+)?/);
    if (!chanceMatch) return null;
    chance = Math.max(0, Math.min(100, Number(chanceMatch[0]))) / 100;
  }
  const sign = effect.action === "increase" ? 1 : -1;
  return sign * percent * 100 * chance * receiverMultiplier;
}

type FreshEffectPriority = {
  freshCount: number;
  effectValue: number;
  /** 同類敵方降防同時可補時，優先較高幅度的效果。 */
  enemyDebuffMagnitude: number;
  enemyDebuffDuration: number;
  hasBeneficialEffect: boolean;
};

/**
 * 沿用強度計算器 B 模式的效果判斷方式，並擴充成三人共用戰鬥：
 * - 我方 BUFF：自身／隊友的正向能力提升。
 * - 敵方 DEBUFF：目前敵人的能力下降。
 * 只有效果能持續到下一次行動，且目前沒有同等或更強的有效效果，
 * 或現有效果會在下一次行動前到期時，才視為值得優先補上的效果。
 */
function getFreshEffectPriority(
  option: TeamCombatActionOption,
  sharedState: TeamCombatSharedState,
  time: number,
  nextActionTime: number,
  currentEnemyId: string | null,
): FreshEffectPriority {
  const timeUntilNextAction = nextActionTime - time;
  const result: FreshEffectPriority = {
    freshCount: 0,
    effectValue: 0,
    enemyDebuffMagnitude: 0,
    enemyDebuffDuration: 0,
    hasBeneficialEffect: false,
  };
  const hasNextAction = Number.isFinite(timeUntilNextAction);

  const activeEffects = getActiveEffectsAtTime(sharedState.timeline, time);
  for (const effect of option.appliedEffects) {
    const isAllyBuff =
      effect.action === "increase" &&
      (effect.targetSide === "self" || effect.targetSide === "ally");
    const isEnemyDebuff =
      effect.action === "decrease" && effect.targetSide === "enemy";
    if (!isAllyBuff && !isEnemyDebuff) continue;
    if (
      ["ultimateGauge", "healing", "control", "damageOverTime"].includes(
        String(effect.category),
      )
    )
      continue;
    if (
      isEnemyDebuff &&
      effect.range !== "all" &&
      effect.targetEnemyId &&
      effect.targetEnemyId !== currentEnemyId
    )
      continue; // 單體 DEBUFF 只對指定的目前敵人生效；全體 DEBUFF 不受 ID 限制。
    result.hasBeneficialEffect = true;
    if (!hasNextAction) continue;
    const durationMatch = effect.duration.match(
      /(\d+(?:\.\d+)?)\s*(秒|分鐘|分)/,
    );
    if (!durationMatch) continue;
    const duration =
      Number(durationMatch[1]) * (durationMatch[2] === "秒" ? 1 : 60);
    if (
      !Number.isFinite(duration) ||
      duration <= 0 ||
      duration + EPSILON < timeUntilNextAction
    )
      continue;

    const groupKey = getEffectTimelineGroupKey(effect);
    const current = activeEffects
      .filter(
        (item) =>
          item.effectKey === groupKey &&
          (item.expiresAt === null || item.expiresAt + EPSILON >= time),
      )
      .sort(
        (a, b) =>
          (b.magnitudeValue ?? -Infinity) - (a.magnitudeValue ?? -Infinity),
      )[0];
    // 有些角色技能的 magnitude 只有「大幅／中幅」文字，實際百分比放在 value。
    // 必須分開解析並 fallback，否則會把可辨識的降防幅度誤判成未知。
    const magnitudeMatch = (effect.magnitude || "").match(/-?\d+(?:\.\d+)?/);
    const valueMatch = (effect.value || "").match(/-?\d+(?:\.\d+)?/);
    const incomingNumber = magnitudeMatch
      ? Number(magnitudeMatch[0])
      : valueMatch
        ? Number(valueMatch[0])
        : null;
    const incomingMagnitude =
      incomingNumber !== null && Number.isFinite(incomingNumber)
        ? Math.abs(incomingNumber)
        : null;
    const stronger =
      current !== undefined &&
      incomingMagnitude !== null &&
      (current.magnitudeValue === null ||
        incomingMagnitude > current.magnitudeValue + EPSILON);
    const expiresBeforeNext =
      current !== undefined &&
      current.expiresAt !== null &&
      current.expiresAt + EPSILON < nextActionTime;

    if (!current || stronger || expiresBeforeNext) {
      result.freshCount += 1;
      result.effectValue += (incomingMagnitude ?? 1) * duration;
      if (isEnemyDebuff) {
        // 當多個降防技能都能補上效果時，幅度較高者應優先，
        // 避免先消耗中幅降防的施放時機，再由大幅降防覆蓋。
        result.enemyDebuffMagnitude = Math.max(
          result.enemyDebuffMagnitude,
          incomingMagnitude ?? 1,
        );
        result.enemyDebuffDuration += duration;
      }
    }
  }
  return result;
}

type TeamEffectSource = {
  characterId: string;
  characterName: string;
  skillKey: TeamSkillKey;
};

type TeamEffectSourceRecord = {
  /** 目前保留的最高幅度來源；較弱效果刷新時間時不會改變。 */
  magnitudeSource: TeamEffectSource | null;
  /** 最近一次成功施放、刷新效果持續時間的來源。 */
  durationSource: TeamEffectSource | null;
};

function getMemberEffectiveSpeed(
  member: TeamMemberScheduleInput,
  time: number,
  timeline: TeamCombatSharedState["timeline"],
  sourcesByGroup: Map<string, TeamEffectSourceRecord>,
): number {
  let speedMultiplier = 1;
  const activeEffects = getActiveEffectsAtTime(timeline, time);
  for (const timed of activeEffects) {
    const effect = timed.effect;
    if (
      effect.category !== "speed" &&
      !/速度/.test(effect.attribute || effect.originalText)
    ) continue;
    if (effect.targetSide !== "self" && effect.targetSide !== "ally") continue;
    const source = sourcesByGroup.get(timed.effectKey)?.durationSource ??
      sourcesByGroup.get(timed.effectKey)?.magnitudeSource;
    if (effect.targetSide === "self" && source?.characterId !== member.id) continue;
    const raw = effect.value || effect.magnitude || "";
    const match = raw.match(/-?\d+(?:\.\d+)?/);
    if (!match) continue;
    const amount = Math.abs(Number(match[0])) / 100;
    if (!Number.isFinite(amount)) continue;
    speedMultiplier += effect.action === "increase" ? amount : -amount;
  }
  return Math.max(0, member.speed * speedMultiplier);
}

function advanceMemberGauge(
  member: TeamMemberScheduleInput,
  state: MemberRuntime,
  toTime: number,
  timeline: TeamCombatSharedState["timeline"],
  sourcesByGroup: Map<string, TeamEffectSourceRecord>,
): void {
  let cursor = state.lastGaugeUpdateTime;
  while (cursor < toTime - EPSILON) {
    // 到期時間點本身仍可供該次行動使用；時間往前推一個極小值後，
    // 才代表接下來累積行動槽時應採用的效果狀態。
    const active = getActiveEffectsAtTime(timeline, cursor + EPSILON);
    const nextExpiry = active.reduce<number>((next, item) =>
      item.expiresAt !== null && item.expiresAt > cursor + EPSILON
        ? Math.min(next, item.expiresAt)
        : next, toTime);
    const segmentEnd = Math.min(toTime, nextExpiry);
    const speed = getMemberEffectiveSpeed(member, cursor + EPSILON, timeline, sourcesByGroup);
    state.actionGaugeProgress += Math.max(0, segmentEnd - cursor) * speed;
    cursor = segmentEnd;
    if (segmentEnd >= toTime - EPSILON) break;
  }
  state.lastGaugeUpdateTime = toTime;
}

function getMemberNextGaugeTime(
  member: TeamMemberScheduleInput,
  state: MemberRuntime,
  now: number,
  timeline: TeamCombatSharedState["timeline"],
  sourcesByGroup: Map<string, TeamEffectSourceRecord>,
): number | null {
  let remaining = Math.max(0, ACTION_GAUGE_SPEED_CONSTANT - state.actionGaugeProgress);
  let cursor = now;
  for (let guard = 0; guard < 100; guard += 1) {
    const active = getActiveEffectsAtTime(timeline, cursor + EPSILON);
    const nextExpiry = active.reduce<number>((next, item) =>
      item.expiresAt !== null && item.expiresAt > cursor + EPSILON
        ? Math.min(next, item.expiresAt)
        : next, Number.POSITIVE_INFINITY);
    const speed = getMemberEffectiveSpeed(member, cursor + EPSILON, timeline, sourcesByGroup);
    if (speed <= EPSILON) return null;
    const secondsNeeded = remaining / speed;
    if (!Number.isFinite(nextExpiry) || cursor + secondsNeeded <= nextExpiry + EPSILON)
      return cursor + secondsNeeded;
    remaining -= speed * (nextExpiry - cursor);
    cursor = nextExpiry;
    if (remaining <= EPSILON) return cursor;
  }
  return null;
}

function getEffectLogEntry(
  timed: TimedEffect,
  time: number,
  source: TeamEffectSourceRecord | undefined,
): TeamActiveEffectLogEntry {
  const effect = timed.effect;
  return {
    effectId: effect.id,
    effectKey: timed.effectKey,
    name: effect.originalText || effect.attribute || effect.category,
    action: effect.action,
    category: effect.category,
    attribute: effect.attribute,
    magnitude: effect.magnitude,
    value: effect.value,
    targetSide: effect.targetSide,
    range: effect.range,
    targetEnemyId: effect.targetEnemyId ?? null,
    startedAt: timed.appliedAt,
    expiresAt: timed.expiresAt,
    endedAt: null,
    endReason: null,
    endedByCharacterId: null,
    endedByCharacterName: null,
    endedBySkillKey: null,
    remainingSeconds:
      timed.expiresAt === null ? null : Math.max(0, timed.expiresAt - time),
    sourceCharacterId: source?.durationSource?.characterId ?? null,
    sourceCharacterName:
      source?.durationSource?.characterName ??
      (effect.id.startsWith("enemy-opening-") ? "敵人開場效果" : null),
    sourceSkillKey: source?.durationSource?.skillKey ?? null,
    magnitudeSourceCharacterId: source?.magnitudeSource?.characterId ?? null,
    magnitudeSourceCharacterName: source?.magnitudeSource?.characterName ??
      (effect.id.startsWith("enemy-opening-") ? "敵人開場效果" : null),
    magnitudeSourceSkillKey: source?.magnitudeSource?.skillKey ?? null,
  };
}

function clampGauge(value: number): number {
  return Math.max(
    0,
    Math.min(MAX_ULTIMATE_GAUGE, Number.isFinite(value) ? value : 0),
  );
}

function getMembers(input: TeamSimulationInput): TeamMemberScheduleInput[] {
  if (input.members.length > 0) return input.members;
  return Object.values(input.configs).map((config) =>
    createTeamMemberScheduleInput(config),
  );
}

function getAvailableOptions(
  member: TeamMemberScheduleInput,
  slot: number,
  time: number,
  sharedState: TeamCombatSharedState,
  gauge: number,
  input: TeamSimulationInput,
  enemyState: TeamEnemyBattleState,
): TeamCombatActionOption[] {
  const target = getCurrentTeamEnemy(enemyState);
  if (!target) return [];

  // 每次行動只把當前目標交給傷害引擎，避免將後續敵人的傷害提前加總。
  const actionContext: TeamCombatContext = {
    ...input,
    enemies: [target.settings],
    enemyElement: input.boss.element ?? null,
  };
  return getTeamCombatActionOptions(
    member,
    slot,
    time,
    sharedState,
    gauge,
    actionContext,
  ).filter(
    (option) => option.available !== false && Number.isFinite(option.damage),
  );
}

function canCast(
  option: TeamCombatActionOption,
  member: TeamMemberScheduleInput,
  runtime: MemberRuntime,
  time: number,
): boolean {
  if (option.skillKey === "skill1") {
    return (
      member.skill1CooldownSeconds !== null &&
      (runtime.lastSkill1Cast === null ||
        time + EPSILON >= runtime.lastSkill1Cast + member.skill1CooldownSeconds)
    );
  }
  if (option.skillKey === "skill2") {
    return (
      member.skill2CooldownSeconds !== null &&
      (runtime.lastSkill2Cast === null ||
        time + EPSILON >= runtime.lastSkill2Cast + member.skill2CooldownSeconds)
    );
  }
  if (option.skillKey === "ultimate")
    return runtime.ultimateGauge >= MAX_ULTIMATE_GAUGE - EPSILON;
  return true;
}

function addBossGaugeToMembers(
  record: TeamBossActionRecord,
  runtime: MemberRuntime[],
  members: TeamMemberScheduleInput[],
): void {
  record.gaugeGrantedToCharacters = record.gaugeGrantedToCharacters.map(
    ({ slot, amount }) => {
      const member = runtime[slot];
      const multiplier = members[slot]?.ultimateGaugeMultiplier ?? 1;
      const actualAmount = amount * multiplier;
      if (member)
        member.ultimateGauge = clampGauge(member.ultimateGauge + actualAmount);
      return { slot, amount: actualAmount };
    },
  );
  if (record.kind === "ultimate") {
    // BOSS 必殺技後，所有角色下一次有可用大招或純治療時優先處理。
    runtime.forEach((member) => {
      member.postBossUltimatePending = true;
    });
  }
}

const OPENING_EFFECT_CONFIG: Record<
  TeamEnemyOpeningEffect["attribute"],
  {
    attribute: string;
    category: EngineEffect["category"];
    values: Record<TeamEnemyOpeningEffect["magnitude"], number>;
  }
> = {
  physicalAttack: {
    attribute: "物攻",
    category: "attack",
    values: { small: 20, medium: 40, large: 60 },
  },
  magicAttack: {
    attribute: "魔攻",
    category: "attack",
    values: { small: 20, medium: 40, large: 60 },
  },
  physicalDefense: {
    attribute: "物防",
    category: "defense",
    values: { small: 20, medium: 30, large: 40 },
  },
  magicDefense: {
    attribute: "魔防",
    category: "defense",
    values: { small: 20, medium: 30, large: 40 },
  },
  speed: {
    attribute: "速度",
    category: "speed",
    values: { small: 20, medium: 40, large: 60 },
  },
};

function createEnemyOpeningEngineEffect(
  enemyId: string,
  effect: TeamEnemyOpeningEffect,
): EngineEffect {
  const config = OPENING_EFFECT_CONFIG[effect.attribute];
  const value = config.values[effect.magnitude];
  const directionText = effect.direction === "up" ? "提升" : "降低";
  const magnitudeText =
    effect.magnitude === "small"
      ? "小幅"
      : effect.magnitude === "medium"
        ? "中幅"
        : "大幅";
  return {
    id: `enemy-opening-${enemyId}-${effect.id}`,
    action: effect.direction === "up" ? "increase" : "decrease",
    targetSide: "enemy",
    range: "single",
    targetEnemyId: enemyId,
    category: config.category,
    attribute: config.attribute,
    searchableCategories: [config.category],
    magnitude: `${magnitudeText}${value}%`,
    value: `${value}%`,
    duration: `${effect.durationSeconds}秒`,
    chance: "",
    originalText: `敵方${directionText}${magnitudeText}${value}%${config.attribute}${effect.durationSeconds}秒`,
    source: "skill",
    calculations: [],
    reviewRequired: false,
    reviewIssues: [],
  };
}

/**
 * 執行第三波三人共用戰鬥。
 * 角色技能、效果時間軸、敵人生命與 BOSS 行動在同一個事件迴圈內結算。
 * 可透過 decisionSequence 重播最佳化器指定的行動前綴；未指定的後續行動
 * 仍使用當下傷害優先策略，供有限寬度搜尋評估候選前綴。
 */
export function simulateTeamBattle(
  input: TeamSimulationInput,
): TeamSimulationResult {
  const warnings: string[] = [];
  const actions: TeamSimulationActionRecord[] = [];
  const bossActions: TeamSimulationBossRecord[] = [];
  const battleLog: TeamSimulationLogEntry[] = [];
  const members = getMembers(input);
  const enemyState = createTeamEnemyBattleState(input.enemies);
  const bossRuntime = createTeamBossRuntime(input.boss);
  let sharedState =
    input.initialSharedState ?? createInitialTeamCombatSharedState();
  // 以 effectKey 保存來源，不只記錄最後一次覆蓋後的效果物件。
  // 同類效果若由 B 角色以較小幅度刷新 A 角色的較大幅度效果，
  // 幅度來源仍是 A，持續時間刷新來源則改為 B。
  const effectSources = new Map<string, TeamEffectSourceRecord>();
  const effectSourcesByGroup = new Map<string, TeamEffectSourceRecord>();
  const recordEffectSource = (
    item: TimedEffect,
    incomingEffect: EngineEffect,
    source: TeamEffectSource,
  ) => {
    const previous = effectSourcesByGroup.get(item.effectKey);
    const incomingProvidesMagnitude = item.effect.id === incomingEffect.id;
    const sourceRecord: TeamEffectSourceRecord = {
      magnitudeSource: incomingProvidesMagnitude
        ? source
        : previous?.magnitudeSource ?? null,
      durationSource: source,
    };
    effectSourcesByGroup.set(item.effectKey, sourceRecord);
    effectSources.set(`${item.effectKey}|${item.appliedAt}`, sourceRecord);
  };

  // 將第三波前預先施放的一、二技能效果真正帶入第三波起始時間軸。
  // 冷卻已在 MemberRuntime 以負數施放時間初始化；這裡同步補上仍未到期的 BUFF／DEBUFF，
  // 避免只扣除冷卻、卻漏掉預先施放效果的持續時間。
  const precastApplications: Array<{
    castTime: number;
    member: TeamMemberScheduleInput;
    skillKey: "skill1" | "skill2";
    effects: EngineEffect[];
  }> = [];
  members.forEach((member) => {
    const config = input.configs[member.id];
    if (!config) return;
    (
      [
        ["skill1", member.initialSkill1CooldownElapsedSeconds],
        ["skill2", member.initialSkill2CooldownElapsedSeconds],
      ] as const
    ).forEach(([skillKey, elapsedSeconds]) => {
      if (
        elapsedSeconds == null ||
        !Number.isFinite(elapsedSeconds) ||
        elapsedSeconds < 0
      )
        return;
      const skill =
        skillKey === "skill1"
          ? getSkillEffectsWithTalent(
              config.character,
              "skill1",
              config.skill1Level,
              config.selectedNode,
            )
          : getSkillEffectsWithTalent(
              config.character,
              "skill2",
              config.skill2Level,
              config.selectedNode,
            );
      // 第三波前預先施放只套用我方效果；敵方 DEBUFF 必須等第三波
      // 實際施放技能時，才依當下攻擊目標套用，不能提前掛到敵人身上。
      const allyEffects = skill.effects.filter(
        (effect) =>
          effect.targetSide === "self" || effect.targetSide === "ally",
      );
      precastApplications.push({
        castTime: -elapsedSeconds,
        member,
        skillKey,
        effects: allyEffects,
      });
      warnings.push(...skill.warnings);
    });
  });
  // 只有 UI 明確設定第三波前施放時間的技能才會進入此清單；這代表該技能已在開戰前實際施放。
  // 即時必殺值效果不會進入持續效果時間軸，因此在這裡結算一次。
  const precastSkillGaugeChanges = members.map(() => 0);
  const initialGaugeForSlot = (slot: number) =>
    input.initialCharacterGauges?.[slot] ?? members[slot]?.initialUltimateGauge ?? 0;
  const applyPrecastGaugeEffects = (
    caster: TeamMemberScheduleInput,
    effects: EngineEffect[],
  ) => {
    effects
      .filter((effect) => effect.category === "ultimateGauge")
      .forEach((effect) => {
        let targetSlots: number[] = [];
        if (effect.targetSide === "self") {
          const slot = members.findIndex((item) => item.id === caster.id);
          if (slot >= 0) targetSlots = [slot];
        } else if (effect.targetSide === "ally") {
          if (effect.range === "all") {
            targetSlots = members.map((_, slot) => slot);
          } else {
            // 模擬器沒有指定我方單體目標欄位；單體回能預設給目前必殺值最低的隊員。
            const slot = members
              .map((_, index) => index)
              .sort(
                (a, b) =>
                  initialGaugeForSlot(a) + precastSkillGaugeChanges[a] -
                    (initialGaugeForSlot(b) + precastSkillGaugeChanges[b]) || a - b,
              )[0];
            if (slot !== undefined) targetSlots = [slot];
          }
        }
        targetSlots.forEach((slot) => {
          const receiver = members[slot];
          const delta = getUltimateGaugeEffectDelta(
            effect,
            receiver?.ultimateGaugeMultiplier ?? 1,
          );
          if (delta === null) {
            warnings.push(`必殺值效果數值無法辨識：「${effect.originalText}」`);
          } else {
            precastSkillGaugeChanges[slot] += delta;
          }
        });
      });
  };

  precastApplications.sort(
    (a, b) =>
      a.castTime - b.castTime ||
      a.member.id.localeCompare(b.member.id) ||
      a.skillKey.localeCompare(b.skillKey),
  );
  precastApplications.forEach(({ castTime, member, skillKey, effects }) => {
    applyPrecastGaugeEffects(member, effects);
    const timelineEffects = effects.filter((effect) => effect.category !== "ultimateGauge");
    if (timelineEffects.length === 0) return;
    const applied = applyEffectsAtCast(
      [sharedState.timeline],
      timelineEffects,
      castTime,
    );
    const nextTimeline = applied.states[0] ?? sharedState.timeline;
    sharedState = {
      timeline: nextTimeline,
      damageEffectHistory:
        nextTimeline.damageEffectHistory ?? sharedState.damageEffectHistory,
    };
    warnings.push(...applied.warnings);
    timelineEffects.forEach((effect) => {
      const effectKey = getEffectTimelineGroupKey(effect);
      nextTimeline.activeEffects
        .filter(
          (item) =>
            item.effectKey === effectKey &&
            Math.abs(item.appliedAt - castTime) <= EPSILON,
        )
        .forEach((item) =>
          recordEffectSource(item, effect, {
            characterId: member.id,
            characterName: member.name,
            skillKey,
          }),
        );
    });
  });

  const openingEngineEffects = (input.enemyOpeningEffects ?? []).flatMap(
    ({ enemyId, effects }) =>
      effects
        .filter(
          (effect) =>
            effect.enabled &&
            Number.isFinite(effect.durationSeconds) &&
            effect.durationSeconds > 0,
        )
        .map((effect) => createEnemyOpeningEngineEffect(enemyId, effect)),
  );
  if (openingEngineEffects.length > 0) {
    const openingResult = applyEffectsAtCast(
      [sharedState.timeline],
      openingEngineEffects,
      0,
    );
    const openingTimeline = openingResult.states[0] ?? sharedState.timeline;
    sharedState = {
      timeline: openingTimeline,
      damageEffectHistory:
        openingTimeline.damageEffectHistory ?? sharedState.damageEffectHistory,
    };
    warnings.push(...openingResult.warnings);
  }
  let totalDamage = 0;
  let totalHealing = 0;
  const supportCastCounts: TeamSimulationResult["supportCastCounts"] = {};
  // 開場效果在模擬開始時就已生效，即使角色尚未行動也必須出現在效果時間軸。
  const effectTimeline: TeamActiveEffectLogEntry[] = getActiveEffectsAtTime(
    sharedState.timeline,
    0,
  ).map((item) =>
    getEffectLogEntry(
      item,
      0,
      effectSources.get(`${item.effectKey}|${item.appliedAt}`),
    ),
  );
  const characterDamageMap = new Map<
    string,
    {
      characterId: string;
      characterName: string;
      slot: number;
      damage: number;
      casts: number;
    }
  >();
  const skillCastCounts: TeamSimulationResult["skillCastCounts"] = {};
  members.forEach((member, slot) => {
    supportCastCounts[member.id] = { healing: 0 };
    skillCastCounts[member.id] = {
      normalAttack: 0,
      skill1: 0,
      skill2: 0,
      ultimate: 0,
    };
    characterDamageMap.set(member.id, {
      characterId: member.id,
      characterName: member.name,
      slot,
      damage: 0,
      casts: 0,
    });
  });

  if (!Number.isFinite(input.durationSeconds) || input.durationSeconds < 0) {
    warnings.push("模擬時間必須是大於或等於零的有效數字。");
  }
  const duration = Number.isFinite(input.durationSeconds)
    ? Math.max(0, input.durationSeconds)
    : 0;
  if (members.length !== 3)
    warnings.push(
      `目前隊伍有 ${members.length} 名角色；疊分樂模擬預期為三名角色。`,
    );

  const runtime: MemberRuntime[] = members.map((member, slot) => {
    if (!Number.isFinite(member.speed) || member.speed <= 0)
      warnings.push(`${member.name}的速度無效，無法安排行動。`);
    const configuredPrecasts =
      Number(member.initialSkill1CooldownElapsedSeconds != null) +
      Number(member.initialSkill2CooldownElapsedSeconds != null);
    const hasElementAdvantage =
      getTeamElementRelation(
        input.configs[member.id]?.character.element,
        input.boss.element,
      ) === "advantage";
    // 第三波前每施放一個預先設定的技能，剋屬時額外取得 5% 必殺值。
    // 與戰鬥中回能相同，套用角色的必殺槽上升特性倍率。
    const precastGaugeBonus = hasElementAdvantage
      ? configuredPrecasts * 500 * (member.ultimateGaugeMultiplier ?? 1)
      : 0;
    const initialGauge =
      input.initialCharacterGauges?.[slot] ?? member.initialUltimateGauge ?? 0;
    return {
      actionPoints: 1,
      initialActionPending: true,
      actionGaugeProgress: 0,
      lastGaugeUpdateTime: 0,
      ultimateGauge: clampGauge(
        initialGauge + precastGaugeBonus + (precastSkillGaugeChanges[slot] ?? 0),
      ),
      lastSkill1Cast:
        member.initialSkill1CooldownElapsedSeconds == null
          ? null
          : -Math.max(0, member.initialSkill1CooldownElapsedSeconds),
      lastSkill2Cast:
        member.initialSkill2CooldownElapsedSeconds == null
          ? null
          : -Math.max(0, member.initialSkill2CooldownElapsedSeconds),
      postBossUltimatePending: false,
    };
  });

  const bossHasActions =
    input.boss.normalAttack.enabled || input.boss.ultimate.enabled;
  const normalInterval = bossHasActions ? ACTION_GAUGE_SPEED_CONSTANT / 68 : 0;
  let nextBossActionTime: number | null =
    normalInterval > 0 ? normalInterval : null;
  let currentTime = 0;
  let iterations = 0;
  const maxIterations = Math.max(2000, members.length * 20000);
  const random = input.random ?? Math.random;
  const decisionPoints: TeamDecisionPoint[] = [];
  let decisionIndex = 0;

  const executeBossAction = (time: number) => {
    const record = resolveNextTeamBossAction(
      time,
      input.boss,
      bossRuntime,
      random,
    );
    if (!record) {
      nextBossActionTime = normalInterval > 0 ? time + normalInterval : null;
      return;
    }
    const bossLogRecord: TeamSimulationBossRecord = { ...record, type: "boss" };
    bossActions.push(bossLogRecord);
    battleLog.push(bossLogRecord);
    addBossGaugeToMembers(record, runtime, members);
    // BOSS 必殺技也佔用這次 BOSS 行動；下一次行動仍依普通攻擊間隔到來。
    nextBossActionTime = normalInterval > 0 ? time + normalInterval : null;
  };

  const processReadyCharacters = (time: number) => {
    // 同一個行動時間點的角色會在此批次內依序結算，但所有紀錄共用同一個 time；
    // 技能結算順序不會額外推進戰鬥時間，也不會加入固定施放延遲。
    const actionBatchTime = time;
    let localGuard = 0;
    while (localGuard++ < 1000) {
      const candidates: Array<{
        slot: number;
        option: TeamCombatActionOption;
        helpsMeetHealingMinimum: boolean;
        postBossResponse: boolean;
        effectPriority: FreshEffectPriority;
      }> = [];
      runtime.forEach((memberRuntime, slot) => {
        if (memberRuntime.actionPoints <= 0) return;
        const member = members[slot];
        const options = getAvailableOptions(
          member,
          slot,
          actionBatchTime,
          sharedState,
          memberRuntime.ultimateGauge,
          input,
          enemyState,
        ).filter((option) => canCast(option, member, memberRuntime, actionBatchTime));
        if (options.length === 0) return;

        const requirement = input.supportRequirements?.find(
          (item) => item.characterId === member.id,
        );
        const character = input.configs[member.id]?.character;
        const counts = supportCastCounts[member.id] ?? { healing: 0 };
        const healingNeeded = requirement?.minimumHealingCastsEnabled
          ? Math.max(0, requirement.minimumHealingCasts ?? 2) - counts.healing
          : 0;
        // 最低回血次數是整場戰鬥的限制，不代表每次回血技能一可用就必須立刻施放。
        // 保留所有技能選項，讓搜尋器能比較「現在回血」與「稍後回血」哪條路線總傷害較高；
        // helpsMeetHealingMinimum 只標記這個回血選項是否能幫助達成尚未完成的最低次數。
        let memberOptions = options.map((option) => ({
          option,
          helpsMeetHealingMinimum:
            healingNeeded > 0 && isHealingSkillOption(character, option.skillKey),
        }));

        if (memberRuntime.postBossUltimatePending) {
          const responseOptions = options.filter(
            (option) =>
              option.skillKey === "ultimate" ||
              isHealingSkillOption(character, option.skillKey),
          );
          if (responseOptions.length > 0) {
            memberOptions = responseOptions.map((option) => ({
              option,
              helpsMeetHealingMinimum:
                healingNeeded > 0 &&
                isHealingSkillOption(character, option.skillKey),
            }));
          }
        }

        const nextActionTime =
          memberRuntime.actionPoints > 1
            ? actionBatchTime
            : getMemberNextGaugeTime(
                member,
                memberRuntime,
                actionBatchTime,
                sharedState.timeline,
                effectSourcesByGroup,
              ) ?? Number.POSITIVE_INFINITY;
        const currentEnemyId =
          getCurrentTeamEnemy(enemyState)?.settings.id ?? null;
        memberOptions.forEach(({ option, helpsMeetHealingMinimum }) => {
          candidates.push({
            slot,
            option,
            helpsMeetHealingMinimum,
            postBossResponse:
              memberRuntime.postBossUltimatePending &&
              (option.skillKey === "ultimate" ||
                isHealingSkillOption(character, option.skillKey)),
            effectPriority: getFreshEffectPriority(
              option,
              sharedState,
              actionBatchTime,
              nextActionTime,
              currentEnemyId,
            ),
          });
        });
      });

      if (candidates.length === 0) break;
      // BOSS 必殺後的回應仍依原規則處理；回血最低次數不在單一步驟強制施放，
      // 而是交由整場搜尋在「必須達標」與「總傷害最高」之間尋找最佳時機。
      // 一般情況不無條件把必殺技排在所有技能前面，避免覆蓋仍有價值的效果。
      const postBossCandidates = candidates.filter(
        (item) => item.postBossResponse,
      );
      let selectionPool =
        postBossCandidates.length > 0 ? postBossCandidates : candidates;

      if (postBossCandidates.length === 0) {
        const freshEffectCandidates = candidates.filter(
          (item) => item.effectPriority.freshCount > 0,
        );
        if (freshEffectCandidates.length > 0) {
          selectionPool = freshEffectCandidates;
        } else {
          const usableCandidates = candidates.filter(
            (item) =>
              !(
                item.effectPriority.hasBeneficialEffect &&
                item.option.damage <= EPSILON &&
                item.option.healing <= EPSILON
              ),
          );
          if (usableCandidates.length > 0) selectionPool = usableCandidates;
        }
      }

      selectionPool.sort((a, b) => {
        const aDebuffMagnitude = a.effectPriority.enemyDebuffMagnitude;
        const bDebuffMagnitude = b.effectPriority.enemyDebuffMagnitude;
        if (Math.abs(aDebuffMagnitude - bDebuffMagnitude) > EPSILON) {
          return bDebuffMagnitude - aDebuffMagnitude;
        }
        const aDebuffDuration = a.effectPriority.enemyDebuffDuration;
        const bDebuffDuration = b.effectPriority.enemyDebuffDuration;
        if (Math.abs(aDebuffDuration - bDebuffDuration) > EPSILON) {
          return bDebuffDuration - aDebuffDuration;
        }
        return (
          b.option.damage - a.option.damage ||
          b.option.healing - a.option.healing ||
          b.effectPriority.effectValue - a.effectPriority.effectValue ||
          a.slot - b.slot ||
          a.option.skillKey.localeCompare(b.option.skillKey)
        );
      });

      const decisionOptions: TeamDecisionOption[] = candidates.map(
        ({ slot, option, helpsMeetHealingMinimum, effectPriority }) => ({
          slot,
          skillKey: option.skillKey,
          damage: Math.max(0, option.damage),
          helpsMeetHealingMinimum,
          hasBeneficialEffect: effectPriority.hasBeneficialEffect,
          freshEffectCount: effectPriority.freshCount,
          effectValue: effectPriority.effectValue,
          enemyDebuffMagnitude: effectPriority.enemyDebuffMagnitude,
          enemyDebuffDuration: effectPriority.enemyDebuffDuration,
        }),
      );
      const defaultCandidate = selectionPool[0];
      const requestedChoice = input.decisionSequence?.[decisionIndex];
      const selectedCandidate = requestedChoice
        ? (candidates.find(
            ({ slot, option }) =>
              slot === requestedChoice.slot &&
              option.skillKey === requestedChoice.skillKey,
          ) ?? defaultCandidate)
        : defaultCandidate;
      const selectedChoice = {
        slot: selectedCandidate.slot,
        skillKey: selectedCandidate.option.skillKey,
      };
      if (input.collectDecisionPoints) {
        decisionPoints.push({
          time: actionBatchTime,
          options: decisionOptions,
          selected: selectedChoice,
        });
      }
      decisionIndex += 1;

      const selected = selectedCandidate;
      const member = members[selected.slot];
      const state = runtime[selected.slot];
      const option = selected.option;
      const targetBefore = getCurrentTeamEnemy(enemyState);
      const gaugeBefore = state.ultimateGauge;
      const effectiveSpeedBeforeAction = getMemberEffectiveSpeed(
        member,
        actionBatchTime,
        sharedState.timeline,
        effectSourcesByGroup,
      );
      const requestedDamage = Math.max(0, option.damage);
      const previousActiveEffects = getActiveEffectsAtTime(
        sharedState.timeline,
        actionBatchTime,
      );
      const damageRecord = applyTeamEnemyDamage(enemyState, requestedDamage);
      const effectiveDamage = damageRecord?.effectiveDamage ?? 0;
      totalDamage += effectiveDamage;
      totalHealing += Math.max(0, option.healing ?? 0);
      sharedState = option.nextSharedState;
      const nextActiveEffects = getActiveEffectsAtTime(
        sharedState.timeline,
        actionBatchTime,
      );
      const nextActiveKeys = new Set(
        nextActiveEffects.map((item) => `${item.effectKey}|${item.appliedAt}`),
      );
      const hasStatusDownClear = option.appliedEffects.some(isStatusDownClear);
      previousActiveEffects.forEach((previousEffect) => {
        const previousKey = `${previousEffect.effectKey}|${previousEffect.appliedAt}`;
        if (nextActiveKeys.has(previousKey)) return;
        const replacement = nextActiveEffects.some(
          (item) => item.effectKey === previousEffect.effectKey,
        );
        const expiredAtAction =
          previousEffect.expiresAt !== null &&
          previousEffect.expiresAt <= actionBatchTime + EPSILON;
        const endReason = expiredAtAction
          ? "expired"
          : replacement
            ? "overwritten"
            : hasStatusDownClear
              ? "cleansed"
              : "overwritten";
        const timelineIndex = effectTimeline.findIndex(
          (entry) =>
            entry.effectKey === previousEffect.effectKey &&
            Math.abs(entry.startedAt - previousEffect.appliedAt) <= EPSILON,
        );
        if (timelineIndex >= 0) {
          effectTimeline[timelineIndex] = {
            ...effectTimeline[timelineIndex],
            endedAt: actionBatchTime,
            endReason,
            endedByCharacterId: endReason === "expired" ? null : member.id,
            endedByCharacterName: endReason === "expired" ? null : member.name,
            endedBySkillKey: endReason === "expired" ? null : option.skillKey,
          };
        }
      });
      const supportKind = getSupportKind(
        input.configs[member.id]?.character,
        option.skillKey,
      );
      if (supportKind) supportCastCounts[member.id][supportKind] += 1;
      if (
        state.postBossUltimatePending &&
        (option.skillKey === "ultimate" ||
          isHealingSkillOption(input.configs[member.id]?.character, option.skillKey))
      ) {
        state.postBossUltimatePending = false;
      }
      skillCastCounts[member.id][option.skillKey] += 1;
      const characterSummary = characterDamageMap.get(member.id);
      if (characterSummary) {
        characterSummary.damage += effectiveDamage;
        characterSummary.casts += 1;
      }
      option.appliedEffects.forEach((effect) => {
        const effectKey = getEffectTimelineGroupKey(effect);
        const matchingTimed = sharedState.timeline.activeEffects.filter(
          (item) =>
            item.effectKey === effectKey &&
            Math.abs(item.appliedAt - actionBatchTime) <= EPSILON,
        );
        matchingTimed.forEach((item) =>
          recordEffectSource(item, effect, {
            characterId: member.id,
            characterName: member.name,
            skillKey: option.skillKey,
          }),
        );
      });
      const activeEffectEntries = getActiveEffectsAtTime(
        sharedState.timeline,
        actionBatchTime,
      )
        .filter((item) => {
          if (item.effect.targetSide !== "enemy") return true;
          if (item.effect.range === "all") return true;

          // 單體敵方效果只記錄在本次行動的目標上；舊資料若缺少 ID，
          // 依預設目標規則視為目前目標，而不是敵方全體。
          return (
            !item.effect.targetEnemyId ||
            item.effect.targetEnemyId === targetBefore?.settings.id
          );
        })
        .map((item) =>
          getEffectLogEntry(
            item,
            actionBatchTime,
            effectSources.get(`${item.effectKey}|${item.appliedAt}`),
          ),
        );
      activeEffectEntries.forEach((entry) => {
        if (
          !effectTimeline.some(
            (existing) =>
              existing.effectId === entry.effectId &&
              existing.startedAt === entry.startedAt &&
              existing.sourceCharacterId === entry.sourceCharacterId,
          )
        ) {
          effectTimeline.push(entry);
        }
      });

      const hasElementAdvantage =
        getTeamElementRelation(
          input.configs[member.id]?.character.element,
          input.boss.element,
        ) === "advantage";
      const baseGaugeGain =
        option.skillKey === "ultimate"
          ? 0
          : (member.ultimateGaugeGain?.[option.skillKey] ?? 0) +
            (hasElementAdvantage ? 500 : 0);
      const gaugeGain =
        baseGaugeGain * (member.ultimateGaugeMultiplier ?? 1);
      // 先結算一般行動回能；施放必殺技時先歸零，再套用技能本身附帶的即時回能效果。
      state.ultimateGauge =
        option.skillKey === "ultimate"
          ? 0
          : clampGauge(gaugeBefore + gaugeGain);
      // 只有程式已選定並執行這次技能後，才結算技能本身附帶的必殺值效果；
      // 候選技能評估階段不會提前增加必殺值。此即時效果不留在 BUFF 時間軸。
      // 自身效果給施放者，我方全體效果給全隊，我方單體效果給目前必殺值最低者。
      option.appliedEffects
        .filter((effect) => effect.category === "ultimateGauge")
        .forEach((effect) => {
          let targetSlots: number[] = [];
          if (effect.targetSide === "self") {
            targetSlots = [selected.slot];
          } else if (effect.targetSide === "ally") {
            if (effect.range === "all") {
              targetSlots = members.map((_, slot) => slot);
            } else {
              const targetSlot = runtime
                .map((item, slot) => ({ slot, gauge: item.ultimateGauge }))
                .sort((a, b) => a.gauge - b.gauge || a.slot - b.slot)[0]?.slot;
              if (targetSlot !== undefined) targetSlots = [targetSlot];
            }
          }
          targetSlots.forEach((slot) => {
            const receiver = members[slot];
            const delta = getUltimateGaugeEffectDelta(
              effect,
              receiver?.ultimateGaugeMultiplier ?? 1,
            );
            if (delta === null) {
              warnings.push(`必殺值效果數值無法辨識：「${effect.originalText}」`);
              return;
            }
            runtime[slot].ultimateGauge = clampGauge(runtime[slot].ultimateGauge + delta);
          });
        });

      const skippedReadyUltimate =
        option.skillKey !== "ultimate" &&
        candidates.some(
          (candidate) =>
            candidate.slot === selected.slot &&
            candidate.option.skillKey === "ultimate",
        );
      const skippedUltimateReason = postBossCandidates.length > 0
        ? "BOSS 必殺後的回應行動優先"
        : candidates.some((candidate) => candidate.helpsMeetHealingMinimum)
          ? "搜尋器保留最低回血次數要求，評估較佳施放時機"
          : candidates.some((candidate) => candidate.effectPriority.freshCount > 0)
            ? "目前有需要補上的增益／減益效果"
            : "當下技能傷害排序較優先";
      const ultimateDecisionNote = skippedReadyUltimate
        ? `必殺值已滿，但本次因「${skippedUltimateReason}」選擇${option.skillKey}，未施放必殺技。`
        : null;
      const actionRecord: TeamSimulationActionRecord = {
        type: "character",
        time: actionBatchTime,
        slot: selected.slot,
        characterId: member.id,
        characterName: member.name,
        skillKey: option.skillKey,
        requestedDamage,
        effectiveDamage,
        enemyId: targetBefore?.settings.id ?? null,
        enemyName: targetBefore?.settings.name ?? null,
        ultimateGaugeBefore: gaugeBefore,
        ultimateGaugeAfter: state.ultimateGauge,
        characterSpeed: effectiveSpeedBeforeAction,
        ultimateDecisionNote,
        healing: Math.max(0, option.healing ?? 0),
        appliedEffects: option.appliedEffects,
        supportKind,
        activeEffects: activeEffectEntries,
      };
      actions.push(actionRecord);
      battleLog.push(actionRecord);
      warnings.push(...option.warnings);

      state.actionPoints = (state.actionPoints - 1) as 0 | 1;
      if (state.actionPoints === 0) {
        state.actionGaugeProgress = 0;
        state.lastGaugeUpdateTime = time;
      }
      if (option.skillKey === "skill1") state.lastSkill1Cast = time;
      if (option.skillKey === "skill2") state.lastSkill2Cast = time;
    }
    if (localGuard >= 1000)
      warnings.push(
        "同一時間點的角色連續行動超過安全上限，已停止該時間點的排程。",
      );
  };

  while (iterations++ < maxIterations) {
    let nextTime = Number.POSITIVE_INFINITY;
    runtime.forEach((state, slot) => {
      if (state.initialActionPending) {
        nextTime = Math.min(nextTime, currentTime);
      } else if (state.actionPoints < 2) {
        const readyAt = getMemberNextGaugeTime(
          members[slot],
          state,
          currentTime,
          sharedState.timeline,
          effectSourcesByGroup,
        );
        if (readyAt !== null) nextTime = Math.min(nextTime, readyAt);
      }
    });
    if (nextBossActionTime !== null)
      nextTime = Math.min(nextTime, nextBossActionTime);
    if (!Number.isFinite(nextTime) || nextTime > duration + EPSILON) break;
    currentTime = Math.max(currentTime, nextTime);

    runtime.forEach((state, slot) => {
      const member = members[slot];
      if (state.initialActionPending) {
        state.initialActionPending = false;
      } else if (state.actionPoints < 2) {
        advanceMemberGauge(
          member,
          state,
          currentTime,
          sharedState.timeline,
          effectSourcesByGroup,
        );
        if (state.actionGaugeProgress >= ACTION_GAUGE_SPEED_CONSTANT - EPSILON) {
          state.actionPoints = (state.actionPoints + 1) as 1 | 2;
          state.actionGaugeProgress = 0;
        }
      }
    });
    // 先更新自然累積；此處不會自動觸發 BOSS 必殺，必須等到下一個 BOSS 行動點。
    if (currentTime >= bossRuntime.lastGaugeUpdateTime) {
      const elapsed = currentTime - bossRuntime.lastGaugeUpdateTime;
      const naturalGain =
        Math.max(0, input.boss.ultimateGaugePerSecond ?? 0) * elapsed;
      const maximum = Math.max(1, input.boss.ultimateGaugeMaximum ?? 10000);
      bossRuntime.ultimateGauge = Math.min(
        maximum,
        bossRuntime.ultimateGauge + naturalGain,
      );
      bossRuntime.lastGaugeUpdateTime = currentTime;
      bossRuntime.ultimateReady =
        bossRuntime.ultimateGauge >= maximum - EPSILON;
    }

    const bossDue =
      nextBossActionTime !== null &&
      nextBossActionTime <= currentTime + EPSILON;
    const hasReadyCharacterUltimate = runtime.some((state, slot) => {
      if (
        state.actionPoints <= 0 ||
        state.ultimateGauge < MAX_ULTIMATE_GAUGE - EPSILON
      )
        return false;
      return getAvailableOptions(
        members[slot],
        slot,
        currentTime,
        sharedState,
        state.ultimateGauge,
        input,
        enemyState,
      ).some(
        (option) =>
          option.skillKey === "ultimate" && option.available !== false,
      );
    });

    if (bossDue && !hasReadyCharacterUltimate) executeBossAction(currentTime);
    processReadyCharacters(currentTime);
    if (bossDue && hasReadyCharacterUltimate) executeBossAction(currentTime);
  }
  if (iterations >= maxIterations)
    warnings.push("戰鬥排程達到安全迭代上限，已提前停止。");

  (input.supportRequirements ?? []).forEach((requirement) => {
    if (!requirement.minimumHealingCastsEnabled) return;
    const member = members.find((item) => item.id === requirement.characterId);
    const actual = supportCastCounts[requirement.characterId]?.healing ?? 0;
    const required = Math.max(0, requirement.minimumHealingCasts ?? 2);
    if (actual < required) {
      warnings.push(
        `${member?.name ?? requirement.characterId}：回血技能最低要求 ${required} 次，實際 ${actual} 次。`,
      );
    }
  });

  const previousWavesScore = Math.max(0, input.previousWavesScore ?? 14064);
  const defeatedAllEnemies =
    enemyState.enemies.length > 0 &&
    enemyState.enemies.every((enemy) => enemy.defeated);
  const remainingSeconds = defeatedAllEnemies
    ? Math.max(0, duration - currentTime)
    : 0;
  // 疊分樂的分數倍率固定為 1.5，不受敵人是否全滅或剩餘時間影響。
  const scoreMultiplier = 1.5;
  const finalScore =
    (previousWavesScore + enemyState.totalEffectiveDamage) *
    16 *
    scoreMultiplier;
  const finalizedEffectTimeline = effectTimeline.map((effect) => {
    if (effect.endReason !== null) return effect;
    if (effect.expiresAt !== null && effect.expiresAt <= duration + EPSILON) {
      return {
        ...effect,
        endedAt: effect.expiresAt,
        endReason: "expired" as const,
      };
    }
    return {
      ...effect,
      endedAt: duration,
      endReason: "battleEnd" as const,
    };
  });

  return {
    actions,
    battleLog,
    bossActions,
    enemyDamageRecords: enemyState.damageRecords,
    enemyState,
    bossRuntime,
    finalSharedState: sharedState,
    totalDamage,
    totalHealing,
    previousWavesScore,
    scoreMultiplier,
    remainingSeconds,
    finalScore,
    supportCastCounts,
    effectTimeline: finalizedEffectTimeline,
    characterDamage: Array.from(characterDamageMap.values()),
    skillCastCounts,
    ...(input.collectDecisionPoints ? { decisionPoints } : {}),
    warnings: [...new Set(warnings)],
  };
}

type TeamBeamNode = {
  sequence: TeamDecisionChoice[];
  result: TeamSimulationResult;
};

const TEAM_BEAM_WIDTH = 4;
const TEAM_MAX_SIMULATIONS = 360;
const TEAM_MAX_DECISIONS = 80;
const TEAM_MAX_BRANCHES_PER_DECISION = 4;

/** 每條候選路線使用相同的 BOSS 隨機序列，避免不同路線因隨機目標而失去可比性。 */
function createTeamSearchRandom(): () => number {
  let state = 0x5f3759df;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 0x100000000;
  };
}

/**
 * 效果覆蓋率只作為搜尋路線的平手判斷與保留多樣路線的依據，
 * 不會加到實際傷害或最終分數，避免為了覆蓋率而犧牲真正傷害。
 */
function getTeamEffectCoverageTieBreak(result: TeamSimulationResult): number {
  return result.effectTimeline.reduce((total, effect) => {
    const relevantCategory = [
      "attack",
      "defense",
      "speed",
      "elementDamage",
      "criticalRate",
      "criticalDamage",
    ].includes(String(effect.category));
    const helpfulDirection =
      (effect.action === "increase" &&
        (effect.targetSide === "self" || effect.targetSide === "ally")) ||
      (effect.action === "decrease" && effect.targetSide === "enemy");
    if (!relevantCategory || !helpfulDirection) return total;
    const duration = Math.max(
      0,
      (effect.endedAt ?? effect.startedAt) - Math.max(0, effect.startedAt),
    );
    const magnitudeMatch = `${effect.value} ${effect.magnitude}`.match(/-?\d+(?:\.\d+)?/);
    const magnitude = magnitudeMatch ? Math.abs(Number(magnitudeMatch[0])) : 1;
    return total + duration * magnitude;
  }, 0);
}

function getTeamSupportRequirementDeficit(
  result: TeamSimulationResult,
  requirements: TeamSimulationInput["supportRequirements"],
): number {
  return (requirements ?? []).reduce((total, requirement) => {
    if (!requirement.minimumHealingCastsEnabled) return total;
    const required = Math.max(0, requirement.minimumHealingCasts ?? 2);
    const actual = result.supportCastCounts[requirement.characterId]?.healing ?? 0;
    return total + Math.max(0, required - actual);
  }, 0);
}

function compareTeamBeamNodes(
  left: TeamBeamNode,
  right: TeamBeamNode,
  requirements: TeamSimulationInput["supportRequirements"],
): number {
  // 先比較「還差幾次」而不是只判斷有沒有達標。
  // 否則 0/2 與 1/2 都被視為未達標，搜尋器可能因為傷害較高而保留完全沒回血的路線。
  const leftDeficit = getTeamSupportRequirementDeficit(left.result, requirements);
  const rightDeficit = getTeamSupportRequirementDeficit(right.result, requirements);
  if (leftDeficit !== rightDeficit) return leftDeficit - rightDeficit;
  if (Math.abs(left.result.totalDamage - right.result.totalDamage) > EPSILON) {
    return right.result.totalDamage - left.result.totalDamage;
  }
  return (
    getTeamEffectCoverageTieBreak(right.result) -
    getTeamEffectCoverageTieBreak(left.result)
  );
}

/**
 * 保留會影響後續輸出的技能分支：高即時傷害、值得刷新／補上的效果、
 * 必殺技，以及能幫助達成最低回血次數的技能。BUFF／DEBUFF 不會因為當下傷害低而被直接剪掉。
 */
function getTeamSearchBranches(
  options: TeamDecisionOption[],
  defaultChoice: TeamDecisionChoice,
): TeamDecisionChoice[] {
  const selected = new Map<string, TeamDecisionChoice>();
  const add = (option: TeamDecisionOption) => {
    selected.set(`${option.slot}:${option.skillKey}`, {
      slot: option.slot,
      skillKey: option.skillKey,
    });
  };
  const defaultOption = options.find(
    (option) =>
      option.slot === defaultChoice.slot &&
      option.skillKey === defaultChoice.skillKey,
  );
  if (defaultOption) add(defaultOption);
  const byEffect = [...options].sort(
    (a, b) =>
      Number(b.helpsMeetHealingMinimum) - Number(a.helpsMeetHealingMinimum) ||
      b.enemyDebuffMagnitude - a.enemyDebuffMagnitude ||
      b.enemyDebuffDuration - a.enemyDebuffDuration ||
      b.freshEffectCount - a.freshEffectCount ||
      b.effectValue - a.effectValue ||
      b.damage - a.damage,
  );
  // 每位有最低回血要求的角色至少保留一條回血分支，避免多名角色同時
  // 有要求時，前兩個高排序選項把其他角色的回血選項全部擠掉。
  const healingOptionBySlot = new Map<number, TeamDecisionOption>();
  byEffect
    .filter((option) => option.helpsMeetHealingMinimum)
    .forEach((option) => {
      if (!healingOptionBySlot.has(option.slot)) {
        healingOptionBySlot.set(option.slot, option);
      }
    });
  healingOptionBySlot.forEach(add);
  byEffect.filter((option) => option.hasBeneficialEffect).slice(0, 1).forEach(add);
  const ultimateOption = [...options]
    .filter((option) => option.skillKey === "ultimate")
    .sort((a, b) => b.damage - a.damage)[0];
  if (ultimateOption) add(ultimateOption);
  [...options]
    .sort((a, b) => b.damage - a.damage || b.effectValue - a.effectValue)
    .slice(0, 1)
    .forEach(add);
  // 保留原本貪婪選擇，確保搜尋至少包含目前策略的路線。
  const defaultLike = [...options].sort(
    (a, b) =>
      Number(b.helpsMeetHealingMinimum) - Number(a.helpsMeetHealingMinimum) ||
      b.enemyDebuffMagnitude - a.enemyDebuffMagnitude ||
      b.enemyDebuffDuration - a.enemyDebuffDuration ||
      b.damage - a.damage ||
      b.effectValue - a.effectValue,
  )[0];
  if (defaultLike) add(defaultLike);
  return Array.from(selected.values()).slice(0, TEAM_MAX_BRANCHES_PER_DECISION);
}

/**
 * B 模式團隊版：以有限寬度搜尋多條完整戰鬥路線。
 * 每個分支都從戰鬥起點重播，並由真實效果時間軸計算後續傷害；
 * 因此增益／減益的覆蓋時間會反映在整場總傷害，而非只看施放當下傷害。
 */
export function optimizeTeamBattle(
  input: TeamSimulationInput,
): TeamSimulationResult {
  const randomSource = input.random ?? createTeamSearchRandom();
  const sharedRandomValues: number[] = [];
  const run = (sequence: TeamDecisionChoice[]): TeamSimulationResult => {
    let randomIndex = 0;
    return simulateTeamBattle({
      ...input,
      // 每條候選路線重播同一串 BOSS 隨機目標；需要更多亂數時才延伸序列。
      random: () => {
        if (randomIndex >= sharedRandomValues.length) {
          sharedRandomValues.push(randomSource());
        }
        return sharedRandomValues[randomIndex++];
      },
      decisionSequence: sequence,
      collectDecisionPoints: true,
    });
  };

  let simulations = 1;
  const initial = run([]);
  let beam: TeamBeamNode[] = [{ sequence: [], result: initial }];
  let best = beam[0];

  for (let depth = 0; depth < TEAM_MAX_DECISIONS; depth += 1) {
    const expanded: TeamBeamNode[] = [];
    let allFinished = true;

    for (const node of beam) {
      const nextPoint = node.result.decisionPoints?.[node.sequence.length];
      if (!nextPoint) {
        expanded.push(node);
        continue;
      }
      allFinished = false;
      const branches = getTeamSearchBranches(
        nextPoint.options,
        nextPoint.selected,
      );
      for (const choice of branches) {
        if (simulations >= TEAM_MAX_SIMULATIONS) break;
        const sequence = [...node.sequence, choice];
        const result = run(sequence);
        simulations += 1;
        const candidate = { sequence, result };
        expanded.push(candidate);
        if (compareTeamBeamNodes(candidate, best, input.supportRequirements) < 0) best = candidate;
      }
      if (simulations >= TEAM_MAX_SIMULATIONS) break;
    }

    if (expanded.length === 0) break;
    expanded.sort((a, b) =>
      compareTeamBeamNodes(a, b, input.supportRequirements),
    );
    const unique = new Map<string, TeamBeamNode>();
    for (const node of expanded) {
      const signature = node.sequence
        .map((choice) => `${choice.slot}:${choice.skillKey}`)
        .join("|");
      if (!unique.has(signature)) unique.set(signature, node);
      if (unique.size >= TEAM_BEAM_WIDTH) break;
    }
    beam = Array.from(unique.values());
    if (beam.length === 0 || allFinished || simulations >= TEAM_MAX_SIMULATIONS) break;
    if (beam.every((node) => !node.result.decisionPoints?.[node.sequence.length])) {
      const completedBest = [...beam].sort((a, b) =>
        compareTeamBeamNodes(a, b, input.supportRequirements),
      )[0];
      if (completedBest && compareTeamBeamNodes(completedBest, best, input.supportRequirements) < 0) best = completedBest;
      break;
    }
  }

  // 搜尋預算用盡時，保留目前已評估路線中傷害最高且滿足最低回血次數的結果。
  const finalResult = best.result;
  const { decisionPoints: _decisionPoints, ...publicResult } = finalResult;
  return {
    ...publicResult,
    optimizationSummary: {
      strategy: "beam-search",
      simulations,
      beamWidth: TEAM_BEAM_WIDTH,
      coverageAware: true,
    },
  };
}
