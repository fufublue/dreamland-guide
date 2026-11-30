import { ACTION_GAUGE_SPEED_CONSTANT, parseCooldownSeconds } from "./ranking";

import type { EngineEffect } from "../../../engine/types/effect";
import type {
  ConfigurableEnvironmentEffect,
  MaximumModeEnvironment,
} from "../types";

import {
  applyCertainTimelineEffectsAtCast,
  applyEffectsAtCast,
  createInitialEffectTimelineState,
  mergeEffectTimelineStates,
  type EffectTimelineState,
  type TimedEffect,
} from "./effectTimeline";
import type { RawTimedEffectV2 } from "./effectTimelineV2";
import { getDamageEffectHistoryStateKeyV2 } from "./effectTimelineV2";
import { isDamageEffectV2 } from "./effectResolutionV2";

export type ScheduledSkillKey =
  | "normalAttack"
  | "skill1"
  | "skill2"
  | "ultimate";

export interface SkillScheduleProgress {
  searchCalls: number;
  memoHits: number;
  memoEntries: number;
  transitionCount: number;
  elapsedMs: number;
  keyBuildMs: number;
  damageCalculationMs: number;
  effectApplicationMs: number;
  actionTimeCalculationMs: number;
  finalAggregationMs: number;
  branchProcessingMs: number;
  environmentApplicationMs: number;
  historyRecordsSeen: number;
  maxHistoryRecords: number;
  depthStats: string;
}

export interface SkillScheduleInput {
  onSearchProgress?: (progress: SkillScheduleProgress) => void;
  speed: number | null;
  remainingSeconds: number;
  environment: MaximumModeEnvironment;
  environmentEnabled?: boolean;

  normalAttackDamage: number | null;
  skill1Damage: number | null;
  skill2Damage: number | null;
  ultimateDamage: number | null;

  skill1Cooldown: string | null;
  skill2Cooldown: string | null;

  /** 第三波開始前，距離進入第三波還有幾秒時預先施放。 */
  initialSkill1CooldownElapsedSeconds?: number | null;
  initialSkill2CooldownElapsedSeconds?: number | null;

  ultimateUses: number | null;
  ultimateGaugeMultiplier: number;
  ultimateGaugePerAction: number;

  calculateDamage?: (
    skillKey: ScheduledSkillKey,
    actionTime: number,
    activeEffects: TimedEffect[],
    activeEnvironment: MaximumModeEnvironment,
    damageEffectHistory: RawTimedEffectV2[],
  ) => number | null;

  calculateHealing?: (
    skillKey: ScheduledSkillKey,
    actionTime: number,
    activeEffects: TimedEffect[],
    damageEffectHistory: RawTimedEffectV2[],
  ) => number | null;

  /** 依角色及敵人實際目標，將等價傷害效果歷史壓縮成目前有效效果鏈。 */
  compactDamageEffectHistory?: (
    history: RawTimedEffectV2[],
    actionTime: number,
  ) => RawTimedEffectV2[];

  getEffectsForSkill?: (skillKey: ScheduledSkillKey) => EngineEffect[];

  // 支援單一狀態或多個初始機率狀態
  initialEffectState?: EffectTimelineState | EffectTimelineState[];
}

export interface ScheduledAction {
  skillKey: ScheduledSkillKey;
  actionTime: number;
  damage: number | null;
  healing: number | null;
}

export interface ScheduledActionProbability {
  skillKey: ScheduledSkillKey;
  actionTime: number;
  probability: number;
  expectedDamage: number;
  expectedHealing: number;
}

export interface SkillScheduleResult {
  actions: ScheduledAction[];
  actionProbabilities: ScheduledActionProbability[];
  totalDamage: number | null;
  totalHealing: number;
  warnings: string[];
}

interface SearchState {
  /** 目前累積的可用行動次數，上限為 2。 */
  actionPoints: 1 | 2;
  /** 下一次行動值累積完成的時間；滿 2 次時暫停累積，因此為 null。 */
  nextActionTime: number | null;
  lastSkill1Cast: number | null;
  lastSkill2Cast: number | null;
  ultimateUses: number;
  ultimateGauge: number;
  hasExited: boolean;
  effectState: EffectTimelineState;
}

interface InternalActionProbability {
  skillKey: ScheduledSkillKey;
  actionTime: number;
  probability: number;
  damageContribution: number;
  healingContribution: number;
}

interface ActionPathNode {
  action: ScheduledAction;
  next: ActionPathNode | null;
}

interface ProbabilityPlanBranch {
  probability: number;
  next: ProbabilityPlanNode | null;
}

/**
 * 以共享節點保存機率分支，避免每個搜尋狀態都複製完整的行動機率陣列。
 */
interface ProbabilityPlanNode {
  action: InternalActionProbability;
  branches: ProbabilityPlanBranch[];
  warnings: string[];
}

interface SearchResult {
  totalDamage: number;
  totalHealing: number;
  representativeProbability: number;
  decision: SearchDecision;
}

type SearchDecision =
  | { kind: "end" }
  | { kind: "wait"; next: SearchResult }
  | {
      kind: "action";
      action: InternalActionProbability;
      scheduledAction: ScheduledAction;
      warnings: string[];
      branches: Array<{ probability: number; next: SearchResult }>;
      representativeNext: SearchResult | null;
    };

interface SearchArtifacts {
  actionPath: ActionPathNode | null;
  probabilityPlan: ProbabilityPlanNode | null;
}

const EPSILON = 1e-9;

/**
 * 必殺槽環境條件：開場 0 秒立即觸發，之後每經過一個 CD 再觸發。
 * fromTime 不含起點、toTime 包含終點；initial=true 時包含 t=0。
 */
export function applyUltimateGaugeEnvironmentTriggers(
  gauge: number,
  environment: MaximumModeEnvironment,
  fromTime: number,
  toTime: number,
  multiplier: number,
  initial = false,
): number {
  const effect = environment.ultimateGaugeIncrease;
  if (!effect?.enabled || !Number.isFinite(toTime) || toTime < 0) return gauge;

  const cooldown = effect.cooldownSeconds;
  let triggerCount = 0;

  if (!Number.isFinite(cooldown) || cooldown <= 0) {
    triggerCount = initial ? 1 : 0;
  } else {
    const throughTo = Math.floor((toTime + EPSILON) / cooldown) + 1;
    const beforeOrAtFrom = initial
      ? 0
      : Math.floor((Math.max(0, fromTime) + EPSILON) / cooldown) + 1;
    triggerCount = Math.max(0, throughTo - beforeOrAtFrom);
  }

  const points = triggerCount * effect.percentage * 100 * multiplier;
  return Math.min(10000, Math.max(0, gauge + points));
}

function isEnvironmentEffectActive(
  effect: ConfigurableEnvironmentEffect,
  actionTime: number,
): boolean {
  if (!effect.enabled || !Number.isFinite(actionTime) || actionTime < 0) {
    return false;
  }

  const cooldown = effect.cooldownSeconds;
  const duration = effect.durationSeconds;

  // CD 不大於 0 時，只計算戰鬥開始時的第一次觸發。
  if (!Number.isFinite(cooldown) || cooldown <= 0) {
    return actionTime <= duration + EPSILON;
  }

  // 找出 actionTime 之前最近一次觸發的時間。
  const lastTriggerTime =
    Math.floor((actionTime + EPSILON) / cooldown) * cooldown;

  return actionTime <= lastTriggerTime + duration + EPSILON;
}

function getActiveEnvironmentAtTime(
  environment: MaximumModeEnvironment,
  actionTime: number,
): MaximumModeEnvironment {
  return {
    attackIncrease: {
      ...environment.attackIncrease,
      enabled: isEnvironmentEffectActive(
        environment.attackIncrease,
        actionTime,
      ),
    },
    defenseReduction: {
      ...environment.defenseReduction,
      enabled: isEnvironmentEffectActive(
        environment.defenseReduction,
        actionTime,
      ),
    },
    attributeDamageIncrease: {
      ...environment.attributeDamageIncrease,
      enabled: isEnvironmentEffectActive(
        environment.attributeDamageIncrease,
        actionTime,
      ),
    },
    attributeResistanceReduction: {
      ...environment.attributeResistanceReduction,
      enabled: isEnvironmentEffectActive(
        environment.attributeResistanceReduction,
        actionTime,
      ),
    },
    speedIncrease: {
      ...environment.speedIncrease,
      enabled: isEnvironmentEffectActive(environment.speedIncrease, actionTime),
    },
    ultimateGaugeIncrease: { ...environment.ultimateGaugeIncrease },
    criticalRateIncrease: environment.criticalRateIncrease
      ? {
          ...environment.criticalRateIncrease,
          enabled: isEnvironmentEffectActive(
            environment.criticalRateIncrease,
            actionTime,
          ),
        }
      : undefined,
    criticalDamageIncrease: environment.criticalDamageIncrease
      ? {
          ...environment.criticalDamageIncrease,
          enabled: isEnvironmentEffectActive(
            environment.criticalDamageIncrease,
            actionTime,
          ),
        }
      : undefined,
    // 自訂減益列只要存在就代表啟用，不再提供獨立啟用開關。
    customEnemyEffects: environment.customEnemyEffects?.map((effect) => ({
      ...effect,
      enabled: isEnvironmentEffectActive(
        { ...effect, enabled: true },
        actionTime,
      ),
    })),
  };
}

type EnvironmentEffectSpec = {
  id: string;
  config: ConfigurableEnvironmentEffect;
  action: EngineEffect["action"];
  category: EngineEffect["category"];
  attribute: string;
  value: number;
  targetEnemyId?: string | null;
};

function getEnvironmentEffectSpecs(
  environment: MaximumModeEnvironment,
): EnvironmentEffectSpec[] {
  const magnitudeValue = (
    magnitude: ConfigurableEnvironmentEffect["magnitude"],
    values: Record<string, number>,
  ) => values[magnitude] ?? 0;

  const specs: EnvironmentEffectSpec[] = [
    {
      id: "environment-attack-increase",
      config: environment.attackIncrease,
      action: "increase",
      category: "attack",
      attribute: "雙攻",
      value: magnitudeValue(environment.attackIncrease.magnitude, {
        small: 20,
        medium: 40,
        large: 60,
      }),
    },
    {
      id: "environment-defense-reduction",
      config: environment.defenseReduction,
      action: "decrease",
      category: "defense",
      attribute: "雙防",
      value: magnitudeValue(environment.defenseReduction.magnitude, {
        small: 20,
        medium: 30,
        large: 40,
      }),
      targetEnemyId:
        environment.defenseReduction.targetScope === "specific"
          ? (environment.defenseReduction.targetEnemyId ??
            "__no-enemy-selected__")
          : null,
    },
    {
      id: "environment-attribute-damage-increase",
      config: environment.attributeDamageIncrease,
      action: "increase",
      category: "attack",
      attribute: "屬性傷害",
      value: magnitudeValue(environment.attributeDamageIncrease.magnitude, {
        small: 20,
        medium: 40,
        large: 60,
      }),
    },
    {
      id: "environment-speed-increase",
      config: environment.speedIncrease,
      action: "increase",
      category: "speed",
      attribute: "速度",
      value: magnitudeValue(environment.speedIncrease.magnitude, {
        small: 20,
        medium: 40,
        large: 60,
      }),
    },
  ];

  // 屬性抗性降低視為獨立的防禦面向，不區分物理／魔法，也不逐一檢查元素。
  specs.push({
    id: "environment-attribute-resistance-reduction",
    config: environment.attributeResistanceReduction,
    action: "decrease",
    category: "defense",
    attribute: "屬性抗性",
    value: magnitudeValue(environment.attributeResistanceReduction.magnitude, {
      small: 20,
      medium: 30,
      large: 40,
    }),
    targetEnemyId:
      environment.attributeResistanceReduction.targetScope === "specific"
        ? (environment.attributeResistanceReduction.targetEnemyId ??
          "__no-enemy-selected__")
        : null,
  });

  const criticalRate = environment.criticalRateIncrease;
  if (criticalRate) {
    specs.push({
      id: "environment-critical-rate-increase",
      config: criticalRate,
      action: "increase",
      category: "criticalRate",
      attribute: "暴擊率",
      value: magnitudeValue(criticalRate.magnitude, {
        small: 20,
        medium: 30,
        large: 40,
      }),
    });
  }

  const criticalDamage = environment.criticalDamageIncrease;
  if (criticalDamage) {
    specs.push({
      id: "environment-critical-damage-increase",
      config: criticalDamage,
      action: "increase",
      category: "criticalDamage",
      attribute: "暴擊傷害",
      value: magnitudeValue(criticalDamage.magnitude, {
        small: 40,
        medium: 60,
        large: 80,
      }),
    });
  }

  for (const custom of environment.customEnemyEffects ?? []) {
    const targetEnemyId =
      custom.targetScope === "specific"
        ? (custom.targetEnemyId ?? "__no-enemy-selected__")
        : null;
    if (custom.type === "defenseReduction") {
      specs.push({
        id: `custom-${custom.id}-defense-reduction`,
        config: { ...custom, enabled: true },
        action: "decrease",
        category: "defense",
        attribute: "雙防",
        value: magnitudeValue(custom.magnitude, {
          small: 20,
          medium: 30,
          large: 40,
        }),
        targetEnemyId,
      });
    } else {
      specs.push({
        id: `custom-${custom.id}-attribute-resistance-reduction`,
        config: { ...custom, enabled: true },
        action: "decrease",
        category: "defense",
        attribute: "屬性抗性",
        value: magnitudeValue(custom.magnitude, {
          small: 20,
          medium: 30,
          large: 40,
        }),
        targetEnemyId,
      });
    }
  }

  return specs;
}

function createEnvironmentEngineEffect(
  spec: EnvironmentEffectSpec,
): EngineEffect {
  const duration = spec.config.durationSeconds;
  return {
    id: spec.id,
    action: spec.action,
    targetSide: spec.action === "increase" ? "ally" : "enemy",
    range: spec.targetEnemyId ? "single" : "all",
    targetEnemyId: spec.targetEnemyId ?? null,
    category: spec.category,
    attribute: spec.attribute,
    searchableCategories: [spec.category],
    magnitude: `${spec.value}%`,
    value: `${spec.value}%`,
    duration: `${duration}秒`,
    chance: "",
    originalText: `最大值環境效果：${spec.attribute}${spec.action === "increase" ? "提升" : "降低"}${spec.value}%，持續${duration}秒`,
    source: "skill",
    calculations: [],
    reviewRequired: false,
    reviewIssues: [],
  };
}

/**
 * 將兩個行動時間點之間發生的外部環境效果依時間順序寫入效果時間軸。
 * fromTime 不含起點、toTime 包含終點；初始呼叫會特別納入 t=0。
 */
type PreparedEnvironmentEffect = {
  cooldownSeconds: number;
  engineEffect: EngineEffect;
};

/**
 * 環境設定在單次排程搜尋期間不會改變，因此預先解析並建立效果物件。
 * 避免每個搜尋分支都重新建立規格、字串及 EngineEffect。
 */
function prepareEnvironmentEffects(
  environment: MaximumModeEnvironment,
): PreparedEnvironmentEffect[] {
  return getEnvironmentEffectSpecs(environment)
    .filter((spec) => spec.config.enabled && spec.value > 0)
    .map((spec) => ({
      cooldownSeconds: spec.config.cooldownSeconds,
      engineEffect: createEnvironmentEngineEffect(spec),
    }));
}

function applyEnvironmentTriggers(
  state: EffectTimelineState,
  preparedEffects: PreparedEnvironmentEffect[],
  fromTime: number,
  toTime: number,
  includeFrom = false,
): EffectTimelineState {
  if (
    preparedEffects.length === 0 ||
    toTime < 0 ||
    toTime + EPSILON < fromTime
  ) {
    return state;
  }

  // 必須保留區間內的每一次環境觸發，不能只套用最後一次。
  // 同類效果會在「前一次尚未到期」時保留較高幅度並刷新期限；
  // 若中間觸發被跳過，可能錯誤切斷效果鏈，讓較早的高幅度效果消失。
  const triggeredEffects: Array<{ time: number; effect: EngineEffect }> = [];

  for (const prepared of preparedEffects) {
    const cooldown = prepared.cooldownSeconds;

    // CD 無效或不大於 0 時，只在戰鬥開始的 t=0 觸發一次。
    if (!Number.isFinite(cooldown) || cooldown <= 0) {
      if (includeFrom && fromTime <= EPSILON && toTime >= -EPSILON) {
        triggeredEffects.push({ time: 0, effect: prepared.engineEffect });
      }
      continue;
    }

    // fromTime 預設不包含起點，toTime 一律包含終點。
    // includeFrom 只用於初始化，讓 t=0 的首次觸發也能寫入時間軸。
    const firstIndex = includeFrom
      ? Math.max(0, Math.ceil((fromTime - EPSILON) / cooldown))
      : Math.max(0, Math.floor((fromTime + EPSILON) / cooldown) + 1);
    const lastIndex = Math.floor((toTime + EPSILON) / cooldown);

    for (
      let triggerIndex = firstIndex;
      triggerIndex <= lastIndex;
      triggerIndex += 1
    ) {
      const triggerTime = Number((triggerIndex * cooldown).toFixed(8));
      if (triggerTime + EPSILON < fromTime && !includeFrom) continue;
      if (triggerTime > toTime + EPSILON) break;
      triggeredEffects.push({
        time: triggerTime,
        effect: prepared.engineEffect,
      });
    }
  }

  if (triggeredEffects.length === 0) return state;
  triggeredEffects.sort((a, b) => a.time - b.time);

  let currentState = state;
  let groupTime = triggeredEffects[0].time;
  let groupEffects: EngineEffect[] = [];

  for (const item of triggeredEffects) {
    if (item.time !== groupTime) {
      currentState = applyCertainTimelineEffectsAtCast(
        currentState,
        groupEffects,
        groupTime,
      );
      groupTime = item.time;
      groupEffects = [];
    }
    groupEffects.push(item.effect);
  }

  currentState = applyCertainTimelineEffectsAtCast(
    currentState,
    groupEffects,
    groupTime,
  );

  return currentState;
}

type UltimateGaugeBranch = {
  gauge: number;
  probability: number;
};

function applyUltimateGaugeEffects(
  initialGauge: number,
  effects: EngineEffect[],
  multiplier: number,
): {
  branches: UltimateGaugeBranch[];
  warnings: string[];
} {
  let branches: UltimateGaugeBranch[] = [
    {
      gauge: initialGauge,
      probability: 1,
    },
  ];

  const warnings: string[] = [];

  const gaugeEffects = effects.filter(
    (effect) =>
      effect.category === "ultimateGauge" &&
      (effect.targetSide === "self" || effect.targetSide === "ally"),
  );

  for (const effect of gaugeEffects) {
    if (effect.action !== "increase" && effect.action !== "decrease") {
      continue;
    }

    const valueMatch = effect.value.match(/-?\d+(?:\.\d+)?/);

    if (!valueMatch) {
      warnings.push(`必殺值效果數值無法辨識：「${effect.originalText}」`);
      continue;
    }

    const percent = Number(valueMatch[0]);

    if (!Number.isFinite(percent)) {
      continue;
    }

    let chance = 1;

    if (effect.chance.trim()) {
      const chanceMatch = effect.chance.match(/\d+(?:\.\d+)?/);

      if (!chanceMatch) {
        warnings.push(`必殺值效果機率無法辨識：「${effect.originalText}」`);
        continue;
      }

      chance = Math.max(0, Math.min(100, Number(chanceMatch[0]))) / 100;
    }

    const points = percent * 100 * multiplier;

    const nextBranches: UltimateGaugeBranch[] = [];

    for (const branch of branches) {
      // 效果未發動
      if (chance < 1) {
        nextBranches.push({
          gauge: branch.gauge,
          probability: branch.probability * (1 - chance),
        });
      }

      // 效果成功發動
      if (chance > 0) {
        const nextGauge =
          effect.action === "increase"
            ? Math.min(10000, branch.gauge + points)
            : Math.max(0, branch.gauge - points);

        nextBranches.push({
          gauge: nextGauge,
          probability: branch.probability * chance,
        });
      }
    }

    // 合併必殺值相同的機率分支
    const merged = new Map<string, UltimateGaugeBranch>();

    for (const branch of nextBranches) {
      const key = branch.gauge.toFixed(8);
      const existing = merged.get(key);

      if (existing) {
        existing.probability += branch.probability;
      } else {
        merged.set(key, { ...branch });
      }
    }

    branches = Array.from(merged.values());
  }

  return {
    branches,
    warnings,
  };
}

/**
 * 取得指定時間點仍有效的效果。
 *
 * 到期時間等於行動時間時，
 * 效果仍參與當次傷害計算。
 */
const activeEffectsAtTimeCache = new WeakMap<
  TimedEffect[],
  Map<number, TimedEffect[]>
>();

function getActiveEffects(
  effects: TimedEffect[],
  actionTime: number,
): TimedEffect[] {
  let timeCache = activeEffectsAtTimeCache.get(effects);
  if (!timeCache) {
    timeCache = new Map<number, TimedEffect[]>();
    activeEffectsAtTimeCache.set(effects, timeCache);
  }

  const cached = timeCache.get(actionTime);
  if (cached) return cached;

  const activeEffects = effects.filter((effect) => {
    if (effect.appliedAt > actionTime) {
      return false;
    }

    return effect.expiresAt === null || effect.expiresAt >= actionTime;
  });
  timeCache.set(actionTime, activeEffects);
  return activeEffects;
}

/**
 * 計算目前有效的速度倍率。
 * 只套用自身或我方全體的速度增減益，與傷害效果的目標判斷一致。
 */
function getSpeedMultiplier(
  effects: TimedEffect[],
  actionTime: number,
): number {
  let strongestIncrease = 0;
  let strongestDecrease = 0;

  for (const timedEffect of effects) {
    const effect = timedEffect.effect;

    if (
      effect.category !== "speed" ||
      effect.attribute !== "速度" ||
      (effect.action !== "increase" && effect.action !== "decrease")
    ) {
      continue;
    }

    if (
      effect.targetSide !== "self" &&
      !(effect.targetSide === "ally" && effect.range === "all")
    ) {
      continue;
    }

    if (
      timedEffect.appliedAt > actionTime + EPSILON ||
      (timedEffect.expiresAt !== null &&
        timedEffect.expiresAt <= actionTime + EPSILON)
    ) {
      continue;
    }

    const value = timedEffect.magnitudeValue;
    if (value === null || !Number.isFinite(value) || value < 0) {
      continue;
    }

    // 同類速度效果不相乘，依效果時間軸保留最高幅度並刷新持續時間。
    if (effect.action === "increase") {
      strongestIncrease = Math.max(strongestIncrease, value);
    } else {
      strongestDecrease = Math.max(strongestDecrease, value);
    }
  }

  return (
    (1 + strongestIncrease / 100) * Math.max(0, 1 - strongestDecrease / 100)
  );
}

/**
 * 依照速度效果的到期時間分段累積行動值。
 * 速度變化時保留已累積的行動值，只用新速度計算剩餘部分。
 */
function calculateNextActionTime(
  startTime: number,
  effectState: EffectTimelineState,
  baseSpeed: number | null,
  environment: MaximumModeEnvironment,
  environmentEnabled: boolean,
): number | null {
  if (
    baseSpeed === null ||
    !Number.isFinite(baseSpeed) ||
    baseSpeed <= 0 ||
    !Number.isFinite(startTime)
  ) {
    return null;
  }

  let accumulatedGauge = 0;
  let cursor = startTime;
  let currentEffectState = effectState;
  const targetGauge = ACTION_GAUGE_SPEED_CONSTANT;
  const speedEnvironmentSpec = environmentEnabled
    ? (getEnvironmentEffectSpecs(environment).find(
        (spec) =>
          spec.id === "environment-speed-increase" && spec.config.enabled,
      ) ?? null)
    : null;

  // 每段只跨越角色速度效果到期點或環境速度觸發點。
  // 環境效果在觸發時會套用至暫存時間軸，沿用同類效果取高值、刷新持續時間的規則。
  for (let segment = 0; segment < 10000; segment += 1) {
    const activeSpeedEffects = currentEffectState.activeEffects.filter(
      (item) => {
        const effect = item.effect;
        return (
          effect.category === "speed" &&
          effect.attribute === "速度" &&
          (effect.action === "increase" || effect.action === "decrease") &&
          item.appliedAt <= cursor + EPSILON &&
          (item.expiresAt === null || item.expiresAt > cursor + EPSILON)
        );
      },
    );

    const multiplier = getSpeedMultiplier(activeSpeedEffects, cursor);
    const currentSpeed = baseSpeed * multiplier;

    let nextBoundary = Number.POSITIVE_INFINITY;
    for (const item of activeSpeedEffects) {
      if (item.expiresAt !== null && item.expiresAt > cursor + EPSILON) {
        nextBoundary = Math.min(nextBoundary, item.expiresAt);
      }
    }

    let nextEnvironmentTrigger: number | null = null;
    if (speedEnvironmentSpec) {
      const cooldown = speedEnvironmentSpec.config.cooldownSeconds;
      if (Number.isFinite(cooldown) && cooldown > 0) {
        nextEnvironmentTrigger =
          (Math.floor((cursor + EPSILON) / cooldown) + 1) * cooldown;
        nextBoundary = Math.min(nextBoundary, nextEnvironmentTrigger);
      }
    }

    if (!Number.isFinite(nextBoundary)) {
      if (currentSpeed <= 0) return null;
      return cursor + (targetGauge - accumulatedGauge) / currentSpeed;
    }

    const segmentDuration = nextBoundary - cursor;
    if (segmentDuration <= EPSILON) {
      cursor = nextBoundary + EPSILON * 2;
      continue;
    }

    if (currentSpeed > 0) {
      const gaugeAvailable = currentSpeed * segmentDuration;
      const gaugeNeeded = targetGauge - accumulatedGauge;

      if (gaugeAvailable + EPSILON >= gaugeNeeded) {
        return cursor + gaugeNeeded / currentSpeed;
      }

      accumulatedGauge += gaugeAvailable;
    }

    cursor = nextBoundary;

    // 到達環境速度觸發點時，立即更新暫存時間軸，保留已累積的行動值。
    if (
      speedEnvironmentSpec &&
      nextEnvironmentTrigger !== null &&
      Math.abs(cursor - nextEnvironmentTrigger) <= EPSILON
    ) {
      const applied = applyEffectsAtCast(
        [currentEffectState],
        [createEnvironmentEngineEffect(speedEnvironmentSpec)],
        cursor,
      );
      if (applied.states.length > 0) {
        currentEffectState =
          mergeEffectTimelineStates(applied.states)[0] ?? currentEffectState;
      }
    }
  }

  return null;
}

/**
 * 當次傷害完成後，移除已到期效果。
 */
function expireEffectsAfterDamage(
  state: EffectTimelineState,
  actionTime: number,
): EffectTimelineState {
  // 大部分行動時間點其實沒有效果到期。若不需要移除任何效果，
  // 保留原陣列與狀態物件身分，讓下游 WeakMap 快取能跨搜尋節點重用。
  let hasExpiredEffect = false;
  for (const effect of state.activeEffects) {
    if (effect.expiresAt !== null && effect.expiresAt <= actionTime) {
      hasExpiredEffect = true;
      break;
    }
  }

  if (!hasExpiredEffect) return state;

  return {
    ...state,
    activeEffects: state.activeEffects.filter((effect) => {
      return effect.expiresAt === null || effect.expiresAt > actionTime;
    }),
  };
}

/**
 * 效果狀態採不可變陣列傳遞。相同 activeEffects／damageEffectHistory 陣列
 * 會在大量搜尋節點中重複出現，因此依陣列身分及行動時間快取完整狀態鍵。
 * WeakMap 不會延長舊分支的生命週期；內層 Map 只保存該陣列實際用過的時間點。
 */
const EMPTY_DAMAGE_EFFECT_HISTORY: RawTimedEffectV2[] = [];
const effectStateKeyCache = new WeakMap<
  TimedEffect[],
  WeakMap<RawTimedEffectV2[], Map<number, string>>
>();

// 單筆 TimedEffect 在建立後不會原地修改（刷新時會建立新物件），
// 因此可快取它對狀態鍵的貢獻，避免每個不同時間點都重新建立物件、
// 執行 isDamageEffectV2、排序物件陣列及 JSON.stringify。
const nonDamageTimedEffectKeyCache = new WeakMap<TimedEffect, string>();

function getNonDamageTimedEffectKey(effect: TimedEffect): string {
  const cached = nonDamageTimedEffectKeyCache.get(effect);
  if (cached !== undefined) return cached;

  // 呼叫端已先排除新版傷害效果，這裡只負責快取其餘效果的固定欄位。
  const key = JSON.stringify([
    effect.effectKey,
    effect.appliedAt,
    effect.expiresAt,
    effect.magnitudeValue,
  ]);
  nonDamageTimedEffectKeyCache.set(effect, key);
  return key;
}

/**
 * 新版 damageEffectHistory 會先依實際承受者及效果面向整理成目前有效的效果鏈，
 * 因此它是傷害效果的唯一 memo key 來源。舊版 activeEffects 中重複的傷害效果
 * 不再參與識別；速度、通用抗性等仍由舊版時間軸處理的效果則完整保留。
 * 機率不參與狀態識別。
 */
function createEffectStateKeyAtTime(
  state: EffectTimelineState,
  actionTime: number,
): string {
  const activeEffects = state.activeEffects;
  const damageEffectHistory =
    state.damageEffectHistory ?? EMPTY_DAMAGE_EFFECT_HISTORY;

  let historyCache = effectStateKeyCache.get(activeEffects);
  if (!historyCache) {
    historyCache = new WeakMap<RawTimedEffectV2[], Map<number, string>>();
    effectStateKeyCache.set(activeEffects, historyCache);
  }

  let timeCache = historyCache.get(damageEffectHistory);
  if (!timeCache) {
    timeCache = new Map<number, string>();
    historyCache.set(damageEffectHistory, timeCache);
  }

  const cached = timeCache.get(actionTime);
  if (cached !== undefined) return cached;

  const nonDamageTimedEffects: TimedEffect[] = [];
  for (const effect of activeEffects) {
    // 新版傷害效果已由 damageEffectHistory 的標準化狀態完整表示；
    // 舊版 activeEffects 中的同一批效果不再重複參與 memo key。
    // 速度、通用抗性等未納入新版傷害解析的效果仍完整保留。
    if (
      effect.appliedAt > actionTime ||
      (effect.expiresAt !== null && effect.expiresAt < actionTime) ||
      isDamageEffectV2(effect.effect)
    ) {
      continue;
    }
    nonDamageTimedEffects.push(effect);
  }
  // 維持原本只依 effectKey 排序的規則，避免改變重複 effectKey 紀錄的鍵順序。
  nonDamageTimedEffects.sort((a, b) => a.effectKey.localeCompare(b.effectKey));
  const nonDamageEffectKeys = nonDamageTimedEffects.map(
    getNonDamageTimedEffectKey,
  );

  const key = JSON.stringify([
    nonDamageEffectKeys,
    getDamageEffectHistoryStateKeyV2(damageEffectHistory),
  ]);

  timeCache.set(actionTime, key);
  return key;
}

/**
 * 建立技能施放排程。
 *
 * 行動最多累積兩次；累積未滿時可選擇等待，累積滿兩次後必須先消耗一次。
 * 同一時間點可連續消耗已累積的行動次數。
 * 技能一、技能二依冷卻時間判定。
 * 必殺技依使用者設定次數施放，不檢查冷卻。
 * 普通攻擊填補其他行動。
 *
 * 支援效果觸發機率分支。
 * 每個效果狀態分支都能獨立最佳化後續技能順序。
 */
export function createSkillSchedule(
  input: SkillScheduleInput,
): SkillScheduleResult {
  if (
    input.speed === null ||
    !Number.isFinite(input.speed) ||
    input.speed <= 0 ||
    !Number.isFinite(input.remainingSeconds) ||
    input.remainingSeconds < 0
  ) {
    return {
      actions: [],
      actionProbabilities: [],
      totalDamage: null,
      totalHealing: 0,
      warnings: ["無法產生行動時間，請檢查角色速度及計算時間。"],
    };
  }

  const skill1Cooldown = parseCooldownSeconds(input.skill1Cooldown);

  const skill2Cooldown = parseCooldownSeconds(input.skill2Cooldown);

  const warnings: string[] = [];

  if (skill1Cooldown === null) {
    warnings.push("技能一冷卻時間無法辨識，暫不安排技能一。");
  }

  if (skill2Cooldown === null) {
    warnings.push("技能二冷卻時間無法辨識，暫不安排技能二。");
  }

  // 技能效果資料在同一次排程中固定，避免搜尋每個節點都重複整理。
  const skillEffectsCache = new Map<ScheduledSkillKey, EngineEffect[]>();
  const getSkillEffects = (skillKey: ScheduledSkillKey): EngineEffect[] => {
    const cached = skillEffectsCache.get(skillKey);
    if (cached) return cached;

    const effects = input.getEffectsForSkill?.(skillKey) ?? [];
    skillEffectsCache.set(skillKey, effects);
    return effects;
  };

  // 取得必殺技效果，判斷是否具有自身立即退場效果。
  const ultimateEffects = getSkillEffects("ultimate");

  const ultimateHasImmediateExit = ultimateEffects.some(
    (effect) =>
      effect.category === "special" &&
      effect.targetSide === "self" &&
      /立即退場/.test(effect.originalText),
  );

  // 留空代表不限制，最多以全部行動時間點作為上限。
  let ultimateUses = input.ultimateUses === null ? Number.MAX_SAFE_INTEGER : 0;

  if (
    input.ultimateUses !== null &&
    (!Number.isFinite(input.ultimateUses) ||
      !Number.isInteger(input.ultimateUses) ||
      input.ultimateUses < 0)
  ) {
    warnings.push("必殺技施放次數必須是大於或等於零的整數。");
  } else if (input.ultimateUses !== null) {
    ultimateUses = input.ultimateUses;
  }

  // 有立即退場效果，而且設定超過一次或不限制時，
  // 自動改成最後一個行動時間點施放一次。
  const delayUltimateUntilEnd =
    ultimateHasImmediateExit &&
    (input.ultimateUses === null || input.ultimateUses > 1);

  if (delayUltimateUntilEnd) {
    ultimateUses = 1;
  }

  const damageValues: Record<ScheduledSkillKey, number | null> = {
    normalAttack: input.normalAttackDamage,
    skill1: input.skill1Damage,
    skill2: input.skill2Damage,
    ultimate: input.ultimateDamage,
  };

  // 取得初始效果狀態。
  // createInitialEffectTimelineState 回傳的是陣列。
  const rawInitialStates = input.initialEffectState
    ? Array.isArray(input.initialEffectState)
      ? input.initialEffectState
      : [input.initialEffectState]
    : createInitialEffectTimelineState();

  // 排除無效的初始效果狀態。
  const validInitialStates = rawInitialStates.filter(
    (state) => Number.isFinite(state.probability) && state.probability > 0,
  );

  if (validInitialStates.length !== rawInitialStates.length) {
    warnings.push("部分初始效果狀態的機率無效，已排除。");
  }

  const initialStates = mergeEffectTimelineStates(validInitialStates);

  const initialProbabilityTotal = initialStates.reduce(
    (sum, state) => sum + state.probability,
    0,
  );

  if (
    !Number.isFinite(initialProbabilityTotal) ||
    initialProbabilityTotal <= 0
  ) {
    return {
      actions: [],
      actionProbabilities: [],
      totalDamage: null,
      totalHealing: 0,
      warnings: [...warnings, "有效初始效果狀態的總機率必須大於零。"],
    };
  }

  // 環境設定在本次排程中固定，預先解析一次即可供所有搜尋分支重用。
  const preparedEnvironmentEffects = prepareEnvironmentEffects(
    input.environment,
  );

  // 同一個不可變效果狀態在相同時間區間可能由多個搜尋分支重複抵達，
  // 使用 WeakMap 快取環境效果套用結果，避免重複執行時間軸更新。
  const environmentApplicationCache = new WeakMap<
    EffectTimelineState,
    Map<string, EffectTimelineState>
  >();
  const applyEnvironmentTriggersCached = (
    state: EffectTimelineState,
    fromTime: number,
    toTime: number,
    includeFrom = false,
  ): EffectTimelineState => {
    let stateCache = environmentApplicationCache.get(state);
    if (!stateCache) {
      stateCache = new Map<string, EffectTimelineState>();
      environmentApplicationCache.set(state, stateCache);
    }
    const cacheKey = `${fromTime}|${toTime}|${includeFrom ? 1 : 0}`;
    const cached = stateCache.get(cacheKey);
    if (cached) return cached;

    const result = applyEnvironmentTriggers(
      state,
      preparedEnvironmentEffects,
      fromTime,
      toTime,
      includeFrom,
    );
    stateCache.set(cacheKey, result);
    return result;
  };

  // 先以不含效果狀態的搜尋條件分組，再以效果狀態鍵查找。
  // 避免每次搜尋都把較長的效果鍵串接進大型字串，並保留完全相同的快取判定條件。
  const memo = new Map<string, Map<string, SearchResult>>();
  let memoEntryCount = 0;
  const searchStartedAt = performance.now();
  let searchCalls = 0;
  let memoHits = 0;
  let transitionCount = 0;
  let keyBuildMs = 0;
  let damageCalculationMs = 0;
  let effectApplicationMs = 0;
  let actionTimeCalculationMs = 0;
  let finalAggregationMs = 0;
  let branchProcessingMs = 0;
  let environmentApplicationMs = 0;
  let historyRecordsSeen = 0;
  let maxHistoryRecords = 0;
  const depthCounters = new Map<
    number,
    {
      searchCalls: number;
      memoHits: number;
      skillCandidates: number;
      effectOutcomes: number;
      gaugeOutcomes: number;
      transitions: number;
    }
  >();
  const getDepthCounter = (depth: number) => {
    let counter = depthCounters.get(depth);
    if (!counter) {
      counter = {
        searchCalls: 0,
        memoHits: 0,
        skillCandidates: 0,
        effectOutcomes: 0,
        gaugeOutcomes: 0,
        transitions: 0,
      };
      depthCounters.set(depth, counter);
    }
    return counter;
  };

  const reportSearchProgress = () => {
    input.onSearchProgress?.({
      searchCalls,
      memoHits,
      memoEntries: memoEntryCount,
      transitionCount,
      elapsedMs: performance.now() - searchStartedAt,
      keyBuildMs,
      damageCalculationMs,
      effectApplicationMs,
      actionTimeCalculationMs,
      finalAggregationMs,
      branchProcessingMs,
      environmentApplicationMs,
      historyRecordsSeen,
      maxHistoryRecords,
      depthStats: Array.from(depthCounters.entries())
        .sort((a, b) => a[0] - b[0])
        .map(
          ([depth, item]) =>
            `${depth}次行動：搜尋 ${item.searchCalls.toLocaleString()}、快取 ${item.memoHits.toLocaleString()}、技能候選 ${item.skillCandidates.toLocaleString()}、效果結果 ${item.effectOutcomes.toLocaleString()}、必殺結果 ${item.gaugeOutcomes.toLocaleString()}、轉移 ${item.transitions.toLocaleString()}`,
        )
        .join("；"),
    });
  };

  // 相同技能、時間點及有效效果狀態的傷害／治療結果可直接重用。
  const damageCache = new Map<string, Map<string, number | null>>();
  const healingCache = new Map<string, Map<string, number | null>>();
  const effectApplicationCache = new Map<
    string,
    Map<string, { states: EffectTimelineState[]; warnings: string[] }>
  >();
  const ultimateGaugeEffectCache = new Map<
    string,
    ReturnType<typeof applyUltimateGaugeEffects>
  >();

  // 同一個效果陣列在相同時間點的下一次行動時間完全相同；
  // 搜尋分支常會重複抵達這種狀態，使用 WeakMap 避免重跑速度時間軸。
  const nextActionTimeCache = new WeakMap<
    TimedEffect[],
    Map<number, number | null>
  >();
  const measureNextActionTime = (
    actionTime: number,
    effectState: EffectTimelineState,
  ): number | null => {
    const effects = effectState.activeEffects;
    let timeCache = nextActionTimeCache.get(effects);
    if (!timeCache) {
      timeCache = new Map<number, number | null>();
      nextActionTimeCache.set(effects, timeCache);
    }

    if (timeCache.has(actionTime)) return timeCache.get(actionTime) ?? null;

    const startedAt = performance.now();
    const result = calculateNextActionTime(
      actionTime,
      effectState,
      input.speed,
      input.environment,
      input.environmentEnabled !== false,
    );
    actionTimeCalculationMs += performance.now() - startedAt;
    timeCache.set(actionTime, result);
    return result;
  };

  // 環境設定在一次角色排程中不會改變，只需按行動時間建立一次有效環境。
  const activeEnvironmentCache = new Map<number, MaximumModeEnvironment>();
  const getCachedActiveEnvironment = (actionTime: number) => {
    const cached = activeEnvironmentCache.get(actionTime);
    if (cached) return cached;
    const activeEnvironment = getActiveEnvironmentAtTime(
      input.environment,
      actionTime,
    );
    activeEnvironmentCache.set(actionTime, activeEnvironment);
    return activeEnvironment;
  };

  function search(
    actionTime: number,
    state: SearchState,
    actionDepth = 0,
  ): SearchResult {
    searchCalls += 1;
    const depthCounter = getDepthCounter(actionDepth);
    depthCounter.searchCalls += 1;
    if (searchCalls % 500 === 0) reportSearchProgress();

    if (state.hasExited || actionTime > input.remainingSeconds + EPSILON) {
      return {
        totalDamage: 0,
        totalHealing: 0,
        representativeProbability: 1,
        decision: { kind: "end" },
      };
    }

    // 將每次施放的原始歷史標準化為目前仍有效的效果鏈，
    // 讓等價效果狀態能共用 memo 與傷害計算快取。
    const originalDamageHistory =
      state.effectState.damageEffectHistory ?? EMPTY_DAMAGE_EFFECT_HISTORY;
    const compactedDamageHistory = input.compactDamageEffectHistory
      ? input.compactDamageEffectHistory(originalDamageHistory, actionTime)
      : originalDamageHistory;
    if (compactedDamageHistory !== originalDamageHistory) {
      state = {
        ...state,
        effectState: {
          ...state.effectState,
          damageEffectHistory: compactedDamageHistory,
        },
      };
    }

    const keyStartedAt = performance.now();
    const historyRecordCount =
      state.effectState.damageEffectHistory?.length ?? 0;
    historyRecordsSeen += historyRecordCount;
    maxHistoryRecords = Math.max(maxHistoryRecords, historyRecordCount);
    const effectStateKey = createEffectStateKeyAtTime(
      state.effectState,
      actionTime,
    );
    const memoBaseKey = [
      actionTime.toFixed(6),
      state.actionPoints,
      state.nextActionTime === null
        ? "paused"
        : state.nextActionTime.toFixed(6),
      state.lastSkill1Cast === null
        ? "none"
        : Math.max(
            0,
            state.lastSkill1Cast + (skill1Cooldown ?? 0) - actionTime,
          ).toFixed(6),
      state.lastSkill2Cast === null
        ? "none"
        : Math.max(
            0,
            state.lastSkill2Cast + (skill2Cooldown ?? 0) - actionTime,
          ).toFixed(6),
      state.ultimateUses,
      state.ultimateGauge,
      state.hasExited,
    ].join("|");
    keyBuildMs += performance.now() - keyStartedAt;

    const memoLookupForBaseState = memo.get(memoBaseKey);
    const cached = memoLookupForBaseState?.get(effectStateKey);

    if (cached) {
      memoHits += 1;
      depthCounter.memoHits += 1;
      return cached;
    }

    const nextGaugeTime = measureNextActionTime(actionTime, state.effectState);
    const isFinalAction =
      nextGaugeTime === null ||
      nextGaugeTime > input.remainingSeconds + EPSILON;

    const candidates: ScheduledSkillKey[] = delayUltimateUntilEnd
      ? isFinalAction
        ? []
        : ["normalAttack"]
      : ["normalAttack"];

    if (
      skill1Cooldown !== null &&
      (state.lastSkill1Cast === null ||
        actionTime + EPSILON >= state.lastSkill1Cast + skill1Cooldown)
    ) {
      candidates.push("skill1");
    }

    if (
      skill2Cooldown !== null &&
      (state.lastSkill2Cast === null ||
        actionTime + EPSILON >= state.lastSkill2Cast + skill2Cooldown)
    ) {
      candidates.push("skill2");
    }

    const canUseUltimate =
      input.ultimateUses === null
        ? state.ultimateGauge >= 10000
        : state.ultimateUses < ultimateUses;

    if (delayUltimateUntilEnd) {
      // 立即退場模式：只能在最後一個行動時間點施放。
      if (isFinalAction && canUseUltimate) {
        candidates.push("ultimate");
      }
    } else if (canUseUltimate) {
      candidates.push("ultimate");
    }

    let bestResult: SearchResult | null = null;

    const activeEffects = getActiveEffects(
      state.effectState.activeEffects,
      actionTime,
    );
    // getActiveEffects 與 createEffectStateKeyAtTime 使用相同的生效邊界；
    // 直接重用剛建立的鍵，避免每個搜尋節點再次 map／sort／JSON.stringify。
    const activeEffectsKey = effectStateKey;
    const activeEnvironment = getCachedActiveEnvironment(actionTime);

    for (const skillKey of candidates) {
      depthCounter.skillCandidates += 1;
      const callbackTimeKey = `${skillKey}|${actionTime.toFixed(6)}`;
      let damageTimeCache = damageCache.get(callbackTimeKey);
      if (!damageTimeCache) {
        damageTimeCache = new Map<string, number | null>();
        damageCache.set(callbackTimeKey, damageTimeCache);
      }
      let healingTimeCache = healingCache.get(callbackTimeKey);
      if (!healingTimeCache) {
        healingTimeCache = new Map<string, number | null>();
        healingCache.set(callbackTimeKey, healingTimeCache);
      }

      // 計算當次傷害；相同狀態不重複呼叫完整傷害計算。
      let damageResult = damageValues[skillKey];
      if (input.calculateDamage) {
        if (damageTimeCache.has(activeEffectsKey)) {
          damageResult = damageTimeCache.get(activeEffectsKey) ?? null;
        } else {
          const damageStartedAt = performance.now();
          damageResult = input.calculateDamage(
            skillKey,
            actionTime,
            activeEffects,
            activeEnvironment,
            state.effectState.damageEffectHistory ?? [],
          );
          damageCalculationMs += performance.now() - damageStartedAt;
          damageTimeCache.set(activeEffectsKey, damageResult);
        }
      }

      // 計算當次治療量；相同狀態直接使用快取。
      let healingResult: number | null = null;
      if (input.calculateHealing) {
        if (healingTimeCache.has(activeEffectsKey)) {
          healingResult = healingTimeCache.get(activeEffectsKey) ?? null;
        } else {
          const healingStartedAt = performance.now();
          healingResult = input.calculateHealing(
            skillKey,
            actionTime,
            activeEffects,
            state.effectState.damageEffectHistory ?? [],
          );
          damageCalculationMs += performance.now() - healingStartedAt;
          healingTimeCache.set(activeEffectsKey, healingResult);
        }
      }

      const candidateWarnings: string[] = [];

      // 傷害數值有效時才保留
      const damage =
        damageResult !== null &&
        Number.isFinite(damageResult) &&
        damageResult >= 0
          ? damageResult
          : null;

      // 治療數值有效時才保留
      let healing = 0;

      if (healingResult !== null && healingResult !== undefined) {
        if (Number.isFinite(healingResult) && healingResult >= 0) {
          healing = healingResult;
        } else {
          candidateWarnings.push(
            `${skillKey} 在 ${actionTime} 秒的治療量無效，已視為 0。`,
          );
        }
      }

      // 傷害與治療都沒有有效數值，才跳過這次技能
      if (damage === null && healing <= 0) {
        continue;
      }

      // 純治療技能的傷害貢獻視為 0
      const damageValue = damage ?? 0;

      // 先計算當次傷害，再判定技能附帶效果。
      const skillEffects = getSkillEffects(skillKey);

      const tracksUltimateGauge = input.ultimateUses === null;
      const baseUltimateGauge = tracksUltimateGauge
        ? skillKey === "ultimate"
          ? 0
          : Math.min(
              10000,
              state.ultimateGauge +
                input.ultimateGaugePerAction * input.ultimateGaugeMultiplier,
            )
        : 0;

      const ultimateGaugeCacheKey = `${skillKey}|${baseUltimateGauge}`;
      let ultimateGaugeResult = ultimateGaugeEffectCache.get(
        ultimateGaugeCacheKey,
      );
      if (!ultimateGaugeResult) {
        const calculatedGaugeResult = applyUltimateGaugeEffects(
          baseUltimateGauge,
          skillEffects,
          input.ultimateGaugeMultiplier,
        );

        // 已指定必殺技施放次數時，必殺值不再影響可否施放；
        // 保留資料警告，但合併必殺值分支，避免產生無用的搜尋組合。
        ultimateGaugeResult = tracksUltimateGauge
          ? calculatedGaugeResult
          : {
              branches: [
                {
                  gauge: 0,
                  probability: calculatedGaugeResult.branches.reduce(
                    (sum, branch) => sum + branch.probability,
                    0,
                  ),
                },
              ],
              warnings: calculatedGaugeResult.warnings,
            };

        ultimateGaugeEffectCache.set(
          ultimateGaugeCacheKey,
          ultimateGaugeResult,
        );
      }

      candidateWarnings.push(...ultimateGaugeResult.warnings);

      let nextEffectStates: EffectTimelineState[];

      if (skillEffects.length > 0) {
        const effectCacheTimeKey = `${skillKey}|${actionTime.toFixed(6)}`;
        let effectTimeCache = effectApplicationCache.get(effectCacheTimeKey);
        if (!effectTimeCache) {
          effectTimeCache = new Map<
            string,
            { states: EffectTimelineState[]; warnings: string[] }
          >();
          effectApplicationCache.set(effectCacheTimeKey, effectTimeCache);
        }
        const effectStartedAt = performance.now();
        let cachedApplication = effectTimeCache.get(effectStateKey);

        if (!cachedApplication) {
          // 以機率 1 計算一次，再於取用時乘回目前狀態機率，
          // 讓相同效果狀態不必反覆建立相同的機率分支。
          const normalizedState: EffectTimelineState = {
            ...state.effectState,
            probability: 1,
          };
          const applied = applyEffectsAtCast(
            [normalizedState],
            skillEffects,
            actionTime,
          );

          const expiredStates =
            applied.states.length === 1
              ? [expireEffectsAfterDamage(applied.states[0], actionTime)]
              : applied.states.map((nextState) =>
                  expireEffectsAfterDamage(nextState, actionTime),
                );
          // 強度計算只保留確定性效果，從單一正規化狀態出發時不會產生機率分支；
          // 只有真的有多個狀態時才需要做合併，避免每個快取未命中都建立大型狀態鍵。
          const normalizedStates =
            expiredStates.length > 1
              ? mergeEffectTimelineStates(expiredStates)
              : expiredStates;

          cachedApplication = {
            states: normalizedStates,
            warnings: applied.warnings,
          };
          effectTimeCache.set(effectStateKey, cachedApplication);
        }

        candidateWarnings.push(...cachedApplication.warnings);
        nextEffectStates = cachedApplication.states.map((nextState) => ({
          ...nextState,
          probability: nextState.probability * state.effectState.probability,
        }));
        effectApplicationMs += performance.now() - effectStartedAt;
      } else {
        // 沒有技能效果時仍需在當次傷害後清除到期效果。
        const effectStartedAt = performance.now();
        nextEffectStates = [
          expireEffectsAfterDamage(state.effectState, actionTime),
        ];
        effectApplicationMs += performance.now() - effectStartedAt;
      }

      const nextStateBase = {
        lastSkill1Cast:
          skillKey === "skill1" ? actionTime : state.lastSkill1Cast,

        lastSkill2Cast:
          skillKey === "skill2" ? actionTime : state.lastSkill2Cast,

        ultimateUses: state.ultimateUses + (skillKey === "ultimate" ? 1 : 0),
        ultimateGauge: baseUltimateGauge,
        hasExited:
          state.hasExited ||
          (skillKey === "ultimate" && ultimateHasImmediateExit),
      };

      // 計算每個效果分支相對於目前狀態的機率。
      // 不先建立 effectTransitions／transitions 兩層暫存陣列：
      // 搜尋節點很多時，這些短命物件會造成大量配置與垃圾回收。
      const currentProbability = state.effectState.probability;
      const effectTransitionCount = nextEffectStates.length;
      const gaugeBranchCount = ultimateGaugeResult.branches.length;
      transitionCount += effectTransitionCount * gaugeBranchCount;
      depthCounter.effectOutcomes += effectTransitionCount;
      depthCounter.gaugeOutcomes += gaugeBranchCount;
      depthCounter.transitions += effectTransitionCount * gaugeBranchCount;

      let totalTransitionProbability = 0;
      for (const nextEffectState of nextEffectStates) {
        const effectProbability =
          currentProbability > 0
            ? nextEffectState.probability / currentProbability
            : 0;
        if (effectProbability <= 0) continue;
        for (const gaugeBranch of ultimateGaugeResult.branches) {
          totalTransitionProbability +=
            effectProbability * gaugeBranch.probability;
        }
      }

      if (totalTransitionProbability <= 0) {
        continue;
      }

      let expectedFutureDamage = 0;
      let expectedFutureHealing = 0;

      let representativeNext: SearchResult | null = null;

      let representativeProbability = 0;
      const branchProcessingStartedAt = performance.now();
      let nestedSearchMs = 0;
      let branchActionTimeMs = 0;
      let branchEnvironmentTimeMs = 0;

      // 搜尋階段只保留勝出候選所需的結果節點；
      // 完整機率計畫與代表性路徑延後到根節點選定後才建立。
      const selectedBranches: Array<{
        probability: number;
        next: SearchResult;
      }> = [];

      for (const nextEffectStateValue of nextEffectStates) {
        const effectTransitionProbability =
          currentProbability > 0
            ? nextEffectStateValue.probability / currentProbability
            : 0;
        if (effectTransitionProbability <= 0) continue;

        // 下一次行動時間只取決於效果狀態，與必殺值分支無關；
        // 將這些工作移到 gauge 分支迴圈外，避免相同狀態重複計算。
        const remainingActionPoints = state.actionPoints - 1;
        const nextGaugeTimeStartedAt = performance.now();
        const nextGaugeTimeForBranch = measureNextActionTime(
          actionTime,
          nextEffectStateValue,
        );
        branchActionTimeMs += performance.now() - nextGaugeTimeStartedAt;

        let nextActionTime = actionTime;
        let nextActionPoints: 1 | 2;
        let nextGaugeTime: number | null;
        let nextEffectState = nextEffectStateValue;

        if (remainingActionPoints > 0) {
          nextActionPoints = remainingActionPoints as 1 | 2;
          nextGaugeTime = nextGaugeTimeForBranch;
        } else if (
          nextGaugeTimeForBranch !== null &&
          nextGaugeTimeForBranch <= input.remainingSeconds + EPSILON
        ) {
          nextActionTime = nextGaugeTimeForBranch;
          nextActionPoints = 1;
          if (input.environmentEnabled !== false) {
            const environmentStartedAt = performance.now();
            nextEffectState = applyEnvironmentTriggersCached(
              nextEffectState,
              actionTime,
              nextActionTime,
            );
            const environmentElapsed = performance.now() - environmentStartedAt;
            environmentApplicationMs += environmentElapsed;
            branchEnvironmentTimeMs += environmentElapsed;
          }
          const nextActionGaugeStartedAt = performance.now();
          nextGaugeTime = measureNextActionTime(
            nextActionTime,
            nextEffectState,
          );
          branchActionTimeMs += performance.now() - nextActionGaugeStartedAt;
        } else {
          nextActionPoints = 1;
          nextGaugeTime = null;
        }

        for (const gaugeBranch of ultimateGaugeResult.branches) {
          const transitionProbability =
            (effectTransitionProbability * gaugeBranch.probability) /
            totalTransitionProbability;
          if (transitionProbability <= 0) continue;

          const gaugeAtNextAction =
            tracksUltimateGauge && input.environmentEnabled !== false
              ? applyUltimateGaugeEnvironmentTriggers(
                  gaugeBranch.gauge,
                  input.environment,
                  actionTime,
                  nextActionTime,
                  input.ultimateGaugeMultiplier,
                )
              : tracksUltimateGauge
                ? gaugeBranch.gauge
                : 0;

          // 每個機率分支仍各自重新最佳化後續技能順序。
          const futureResult =
            remainingActionPoints === 0 &&
            (nextGaugeTimeForBranch === null ||
              nextGaugeTimeForBranch > input.remainingSeconds + EPSILON)
              ? {
                  totalDamage: 0,
                  totalHealing: 0,
                  representativeProbability: 1,
                  decision: { kind: "end" } as SearchDecision,
                }
              : (() => {
                  const nestedSearchStartedAt = performance.now();
                  const result = search(
                    nextActionTime,
                    {
                      ...nextStateBase,
                      actionPoints: nextActionPoints,
                      nextActionTime: nextGaugeTime,
                      ultimateGauge: gaugeAtNextAction,
                      effectState: nextEffectState,
                    },
                    actionDepth + 1,
                  );
                  nestedSearchMs += performance.now() - nestedSearchStartedAt;
                  return result;
                })();

          expectedFutureDamage +=
            futureResult.totalDamage * transitionProbability;

          expectedFutureHealing +=
            futureResult.totalHealing * transitionProbability;

          selectedBranches.push({
            probability: transitionProbability,
            next: futureResult,
          });

          // 找出機率最高的完整排程分支；路徑本身延後建立。
          const branchProbability =
            transitionProbability * futureResult.representativeProbability;

          if (branchProbability > representativeProbability) {
            representativeProbability = branchProbability;
            representativeNext = futureResult;
          }
        }
      }

      branchProcessingMs += Math.max(
        0,
        performance.now() -
          branchProcessingStartedAt -
          nestedSearchMs -
          branchActionTimeMs -
          branchEnvironmentTimeMs,
      );

      const candidateResult: SearchResult = {
        totalDamage: damageValue + expectedFutureDamage,
        totalHealing: healing + expectedFutureHealing,
        representativeProbability,
        decision: {
          kind: "action",
          action: {
            skillKey,
            actionTime,
            probability: 1,
            damageContribution: damageValue,
            healingContribution: healing,
          },
          scheduledAction: { skillKey, actionTime, damage, healing },
          branches: selectedBranches,
          representativeNext,
          warnings: [...new Set(candidateWarnings)],
        },
      };

      if (
        bestResult === null ||
        candidateResult.totalDamage > bestResult.totalDamage
      ) {
        bestResult = candidateResult;
      }
    }

    // 累積未滿 2 次時可等待下一次行動值完成；滿 2 次時不再累積。
    if (
      state.actionPoints < 2 &&
      state.nextActionTime !== null &&
      state.nextActionTime <= input.remainingSeconds + EPSILON
    ) {
      const waitedEffectState =
        input.environmentEnabled === false
          ? state.effectState
          : (() => {
              const environmentStartedAt = performance.now();
              const result = applyEnvironmentTriggersCached(
                state.effectState,
                actionTime,
                state.nextActionTime,
              );
              environmentApplicationMs +=
                performance.now() - environmentStartedAt;
              return result;
            })();

      const waitedGauge =
        input.ultimateUses === null && input.environmentEnabled !== false
          ? applyUltimateGaugeEnvironmentTriggers(
              state.ultimateGauge,
              input.environment,
              actionTime,
              state.nextActionTime,
              input.ultimateGaugeMultiplier,
            )
          : input.ultimateUses === null
            ? state.ultimateGauge
            : 0;

      const waitResult = search(
        state.nextActionTime,
        {
          ...state,
          actionPoints: 2,
          nextActionTime: null,
          ultimateGauge: waitedGauge,
          effectState: waitedEffectState,
        },
        actionDepth,
      );

      if (
        bestResult === null ||
        waitResult.totalDamage > bestResult.totalDamage
      ) {
        bestResult = {
          totalDamage: waitResult.totalDamage,
          totalHealing: waitResult.totalHealing,
          representativeProbability: waitResult.representativeProbability,
          decision: { kind: "wait", next: waitResult },
        };
      }
    }

    const result = bestResult ?? {
      totalDamage: 0,
      totalHealing: 0,
      representativeProbability: 1,
      decision: { kind: "end" } as SearchDecision,
    };

    let memoForBaseState = memo.get(memoBaseKey);
    if (!memoForBaseState) {
      memoForBaseState = new Map<string, SearchResult>();
      memo.set(memoBaseKey, memoForBaseState);
    }
    if (!memoForBaseState.has(effectStateKey)) memoEntryCount += 1;
    memoForBaseState.set(effectStateKey, result);

    return result;
  }

  // 第一階段搜尋只計算期望值與最佳決策，不建立完整機率計畫／代表路徑。
  // 根節點確定最佳決策後，才沿著勝出決策 DAG 建立輸出所需資料。
  const artifactCache = new WeakMap<SearchResult, SearchArtifacts>();
  const buildSearchArtifacts = (result: SearchResult): SearchArtifacts => {
    const cached = artifactCache.get(result);
    if (cached) return cached;

    let artifacts: SearchArtifacts;
    const decision = result.decision;

    if (decision.kind === "end") {
      artifacts = { actionPath: null, probabilityPlan: null };
    } else if (decision.kind === "wait") {
      // 等待本身不是技能行動，直接沿用等待後的最佳排程。
      artifacts = buildSearchArtifacts(decision.next);
    } else {
      const branches: ProbabilityPlanBranch[] = decision.branches.map(
        (branch) => ({
          probability: branch.probability,
          next: buildSearchArtifacts(branch.next).probabilityPlan,
        }),
      );
      const representativePath = decision.representativeNext
        ? buildSearchArtifacts(decision.representativeNext).actionPath
        : null;

      artifacts = {
        actionPath: {
          action: decision.scheduledAction,
          next: representativePath,
        },
        probabilityPlan: {
          action: decision.action,
          branches,
          warnings: decision.warnings,
        },
      };
    }

    artifactCache.set(result, artifacts);
    return artifacts;
  };

  // 第二階段：只沿著根節點勝出的決策分支，建立機率計畫與代表性路徑。
  const artifactBuildStartedAt = performance.now();

  // 將所有初始狀態的計算結果合併。
  let expectedTotalDamage = 0;
  let expectedTotalHealing = 0;

  let representativePath: ActionPathNode | null = null;

  let representativeProbability = -1;

  const rootProbabilityPlans: Array<{
    plan: ProbabilityPlanNode | null;
    weight: number;
  }> = [];

  for (const initialState of initialStates) {
    const initialWeight = initialState.probability / initialProbabilityTotal;

    if (initialWeight <= 0) {
      continue;
    }

    // 第三波起始必殺值設定
    // 7000 = 原本起始值（進入兩波 + 擊殺三隻小怪 + 一次行動）
    // 500 = 每次受到攻擊增加的必殺值
    // 如果未來要調整預設受到攻擊的次數，只需要修改下面的 2
    const assumedReceivedAttacks = 2;

    const startingEffectState =
      input.environmentEnabled === false
        ? initialState
        : applyEnvironmentTriggersCached(initialState, 0, 0, true);

    const result = search(0, {
      // 戰鬥開始時已有一次可用行動。
      actionPoints: 1,
      nextActionTime: calculateNextActionTime(
        0,
        startingEffectState,
        input.speed,
        input.environment,
        input.environmentEnabled !== false,
      ),
      lastSkill1Cast:
        input.initialSkill1CooldownElapsedSeconds === null ||
        input.initialSkill1CooldownElapsedSeconds === undefined
          ? null
          : -Math.max(0, input.initialSkill1CooldownElapsedSeconds),
      lastSkill2Cast:
        input.initialSkill2CooldownElapsedSeconds === null ||
        input.initialSkill2CooldownElapsedSeconds === undefined
          ? null
          : -Math.max(0, input.initialSkill2CooldownElapsedSeconds),
      ultimateUses: 0,
      ultimateGauge:
        input.environmentEnabled === false
          ? Math.min(
              10000,
              (7000 + assumedReceivedAttacks * 500) *
                input.ultimateGaugeMultiplier,
            )
          : applyUltimateGaugeEnvironmentTriggers(
              Math.min(
                10000,
                (7000 + assumedReceivedAttacks * 500) *
                  input.ultimateGaugeMultiplier,
              ),
              input.environment,
              0,
              0,
              input.ultimateGaugeMultiplier,
              true,
            ),
      effectState: startingEffectState,
      hasExited: false,
    });

    expectedTotalDamage += result.totalDamage * initialWeight;
    expectedTotalHealing += result.totalHealing * initialWeight;

    const artifacts = buildSearchArtifacts(result);
    rootProbabilityPlans.push({
      plan: artifacts.probabilityPlan,
      weight: initialWeight,
    });

    const branchProbability = initialWeight * result.representativeProbability;

    if (branchProbability > representativeProbability) {
      representativeProbability = branchProbability;

      representativePath = artifacts.actionPath;
    }
  }

  finalAggregationMs += performance.now() - artifactBuildStartedAt;

  // 從最終選定的搜尋 DAG 一次彙總所有行動機率及提醒，
  // 不在每一個遞迴節點重複複製、合併整份陣列。
  const aggregationStartedAt = performance.now();
  const aggregatedActions = new Map<string, InternalActionProbability>();
  const planWarnings = new Set<string>();
  const pendingWeights = new Map<ProbabilityPlanNode, number>();
  const pendingNodes: ProbabilityPlanNode[] = [];

  const addPendingPlan = (node: ProbabilityPlanNode | null, weight: number) => {
    if (!node || weight <= 0) return;

    const existingWeight = pendingWeights.get(node);
    if (existingWeight === undefined) {
      pendingWeights.set(node, weight);
      pendingNodes.push(node);
    } else {
      pendingWeights.set(node, existingWeight + weight);
    }
  };

  for (const root of rootProbabilityPlans) {
    addPendingPlan(root.plan, root.weight);
  }

  let pendingIndex = 0;
  while (pendingIndex < pendingNodes.length) {
    const node = pendingNodes[pendingIndex++];
    const addedWeight = pendingWeights.get(node) ?? 0;
    pendingWeights.delete(node);

    if (addedWeight <= 1e-15) continue;

    const action = node.action;
    const actionKey = `${action.skillKey}|${action.actionTime.toFixed(6)}`;
    const existing = aggregatedActions.get(actionKey);

    if (existing) {
      existing.probability += action.probability * addedWeight;
      existing.damageContribution += action.damageContribution * addedWeight;
      existing.healingContribution += action.healingContribution * addedWeight;
    } else {
      aggregatedActions.set(actionKey, {
        ...action,
        probability: action.probability * addedWeight,
        damageContribution: action.damageContribution * addedWeight,
        healingContribution: action.healingContribution * addedWeight,
      });
    }

    node.warnings.forEach((warning) => planWarnings.add(warning));

    for (const branch of node.branches) {
      addPendingPlan(branch.next, addedWeight * branch.probability);
    }
  }

  const combinedActionProbabilities = Array.from(aggregatedActions.values());
  const actionProbabilities: ScheduledActionProbability[] =
    combinedActionProbabilities.map((item) => ({
      skillKey: item.skillKey,
      actionTime: item.actionTime,
      probability: item.probability,
      expectedDamage:
        item.probability > 0 ? item.damageContribution / item.probability : 0,
      expectedHealing:
        item.probability > 0 ? item.healingContribution / item.probability : 0,
    }));
  const representativeActions: ScheduledAction[] = [];
  let pathNode = representativePath;
  while (pathNode) {
    representativeActions.push(pathNode.action);
    pathNode = pathNode.next;
  }

  finalAggregationMs += performance.now() - aggregationStartedAt;
  reportSearchProgress();

  return {
    actions: representativeActions,
    actionProbabilities,
    totalDamage:
      combinedActionProbabilities.length > 0 ? expectedTotalDamage : null,
    totalHealing: expectedTotalHealing,
    warnings: [...new Set([...warnings, ...planWarnings])],
  };
}
