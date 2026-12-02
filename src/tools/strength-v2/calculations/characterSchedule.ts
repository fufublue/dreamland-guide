import type { EngineCharacter } from "../../../engine/types/character";
import type { EngineEffect } from "../../../engine/types/effect";

import type {
  CharacterCombatStats,
  MaximumModeEnvironment,
  StrengthCalculationMode,
  StrengthEnemySettings,
  SkillLevelType,
  TalentNodeSelection,
  SkillDamageResult,
} from "../types";

import { calculateCharacterNormalAttackDamage } from "./normalAttackDamage";

import { calculateCharacterSkillDamage } from "./skillDamage";

import { getSkillEffectsWithTalent, type SkillSlot } from "./effects";

import {
  createSkillSchedule,
  type SkillScheduleResult,
  type ScheduledSkillKey,
} from "./skillSchedule";

import { getBreakthroughUltimateGaugeMultiplier } from "./breakthroughTrait";

import type { EffectTimelineState } from "./effectTimeline";
import type { RawTimedEffectV2 } from "./effectTimelineV2";
import {
  compactDamageEffectHistoryForDamageV2,
  toDamageElementV2,
} from "./effectResolutionV2";

type ElementRelation = Parameters<
  typeof calculateCharacterSkillDamage
>[0]["elementRelation"];

type SkillLevel = Parameters<
  typeof calculateCharacterSkillDamage
>[0]["skillLevel"];

export interface CharacterSkillScheduleInput {
  character: EngineCharacter;

  normalAttackLevel: SkillLevelType;
  skillLevel: SkillLevel;

  skill1Level?: SkillLevel;
  skill2Level?: SkillLevel;
  ultimateLevel?: SkillLevel;
  skillCoefficientOverrides?: Partial<Record<SkillSlot, string>>;

  selectedNode: TalentNodeSelection;

  stats: CharacterCombatStats;

  // 同一場戰鬥中的全部敵人
  enemies: StrengthEnemySettings[];

  elementRelation: ElementRelation;

  mode: StrengthCalculationMode;
  environment: MaximumModeEnvironment;

  speed: number | null;
  remainingSeconds: number;
  ultimateUses: number | null;
  initialSkill1CooldownElapsedSeconds?: number | null;
  initialSkill2CooldownElapsedSeconds?: number | null;

  // 武器與掛件傷害加成
  weaponDamageBonus?: number | null;
  hangingTraitDamageBonus?: number | null;

  // 角色滿突破傷害特性，使用百分點格式（例如 10 代表 10%）
  breakthroughTraitDamageBonus?: number | null;

  // 是否將自身生命值條件視為成立
  treatSelfHpConditionAsMet?: boolean;

  initialEffectState?: EffectTimelineState[];
  onSearchProgress?: (progress: {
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
    historyCompactionMs: number;
    historyCompactionCalls: number;
    historyCompactionFastPathHits: number;
    historyCompactionCacheHits: number;
    historyCompactionCacheMisses: number;
    historyCompactionCacheKeyBuildMs: number;
    historyCompactionResolveCalls: number;
    effectStateKeyBuildMs: number;
    memoStateKeyBuildMs: number;
    memoLookupMs: number;
    candidateGenerationMs: number;
    scheduledSkillResultCalculations: number;
    scheduledNormalAttackCalculations: number;
    healingResultReuses: number;
    healingFallbackCalculations: number;
    damageCacheHits: number;
    damageCacheMisses: number;
    healingCacheHits: number;
    healingCacheMisses: number;
    depthStats: string;
  }) => void;

  // 角色突破治療特性
  breakthroughTraitHealingBonus?: number | null;

  // 掛件治癒特性
  hangingTraitHealingBonus?: number | null;
}

/**
 * 將技能欄位對應到角色技能資料。
 */
function getSkillSlot(skillKey: ScheduledSkillKey): SkillSlot | null {
  switch (skillKey) {
    case "skill1":
      return "skill1";

    case "skill2":
      return "skill2";

    case "ultimate":
      return "ultimate";

    default:
      return null;
  }
}

/**
 * 取得技能傷害的期望值。
 */
function getExpectedDamage(result: SkillDamageResult): number | null {
  return result.expectedDamage;
}

/**
 * 建立角色技能排程。
 *
 * coefficient：
 * 使用固定傷害，不計入戰鬥中觸發的自身效果。
 *
 * maximum：
 * 使用固定傷害，依最大值模式環境設定計算。
 *
 * selfEffects：
 * 每個行動時間點依照當下有效效果重新計算傷害，
 * 並將技能附帶效果交給效果時間軸處理。
 *
 * 普通攻擊及單體技能只攻擊第一隻敵人。
 * 全體技能則計算全部敵人並加總傷害。
 */
export function createCharacterSkillSchedule(
  input: CharacterSkillScheduleInput,
): SkillScheduleResult {
  const {
    character,
    normalAttackLevel,
    skillLevel,
    skill1Level = skillLevel,
    skill2Level = skillLevel,
    ultimateLevel = skillLevel,
    selectedNode,
    stats,
    enemies,
    elementRelation,
    mode,
    environment,
    speed,
    remainingSeconds,
    ultimateUses,
    weaponDamageBonus,
    hangingTraitDamageBonus,
    treatSelfHpConditionAsMet = true,
    initialEffectState,
  } = input;

  const warnings: string[] = [];
  // 每次普通攻擊或一般技能增加的基礎必殺值
  const ultimateGaugePerAction = elementRelation === "advantage" ? 1500 : 1000;
  const ultimateGaugeMultiplier = getBreakthroughUltimateGaugeMultiplier(
    character.maxBreakthroughTrait,
  );

  // 普通攻擊固定使用第一隻敵人
  const priorityEnemy = enemies[0] ?? null;

  const skillEffectsCache = new Map<SkillSlot, EngineEffect[]>();
  const skillEffectsResultCache = new Map<
    SkillSlot,
    ReturnType<typeof getSkillEffectsWithTalent>
  >();

  /**
   * 取得套用天賦後的技能效果。
   *
   * 同時快取完整解析結果，讓排程中的每次傷害計算都能重用，
   * 不必反覆解析相同角色、技能等級與天賦節點。
   */
  function getSkillEffectsResult(skillSlot: SkillSlot) {
    const cached = skillEffectsResultCache.get(skillSlot);
    if (cached) return cached;

    const levelForSlot =
      skillSlot === "skill1"
        ? skill1Level
        : skillSlot === "skill2"
          ? skill2Level
          : ultimateLevel;

    const result = getSkillEffectsWithTalent(
      character,
      skillSlot,
      levelForSlot,
      selectedNode,
    );

    skillEffectsResultCache.set(skillSlot, result);
    skillEffectsCache.set(skillSlot, result.effects);
    warnings.push(...result.warnings);

    return result;
  }

  function getSkillEffects(skillSlot: SkillSlot): EngineEffect[] {
    return (
      skillEffectsCache.get(skillSlot) ??
      getSkillEffectsResult(skillSlot).effects
    );
  }

  /**
   * 計算普通攻擊傷害。
   */
  function calculateNormalAttack(
    activeEffects: Parameters<
      typeof calculateCharacterNormalAttackDamage
    >[0]["activeEffects"],
    activeEnvironment: MaximumModeEnvironment = environment,
    damageEffectHistory: RawTimedEffectV2[] = [],
    actionTime = 0,
  ): number | null {
    const result = calculateCharacterNormalAttackDamage({
      character,
      normalAttackLevel,
      selectedNode,
      stats,
      enemy: priorityEnemy,
      elementRelation,
      mode,
      environment: activeEnvironment,
      activeEffects,
      damageEffectHistory,
      actionTime,
      weaponDamageBonus,
      hangingTraitDamageBonus,
      breakthroughTraitDamageBonus: input.breakthroughTraitDamageBonus,
    });

    warnings.push(...result.warnings);

    return getExpectedDamage(result.damage);
  }

  /**
   * 計算指定技能的完整傷害及治療結果。
   */
  function calculateSkillResult(
    skillSlot: SkillSlot,
    activeEffects: Parameters<
      typeof calculateCharacterSkillDamage
    >[0]["activeEffects"],
    activeEnvironment: MaximumModeEnvironment = environment,
    damageEffectHistory?: RawTimedEffectV2[],
    actionTime = 0,
  ) {
    const levelForSlot =
      skillSlot === "skill1"
        ? skill1Level
        : skillSlot === "skill2"
          ? skill2Level
          : ultimateLevel;

    const result = calculateCharacterSkillDamage({
      character,
      skillSlot,
      skillLevel: levelForSlot,

      coefficientOverride: input.skillCoefficientOverrides?.[skillSlot],

      selectedNode,
      stats,
      enemies,
      elementRelation,
      mode,
      environment: activeEnvironment,
      activeEffects,
      damageEffectHistory,
      actionTime,

      weaponDamageBonus,
      hangingTraitDamageBonus,
      breakthroughTraitDamageBonus: input.breakthroughTraitDamageBonus,

      breakthroughTraitHealingBonus: input.breakthroughTraitHealingBonus,

      hangingTraitHealingBonus: input.hangingTraitHealingBonus,

      treatSelfHpConditionAsMet,
      skillEffectsResult: getSkillEffectsResult(skillSlot),
    });

    warnings.push(...result.warnings);

    return result;
  }

  /**
   * 取得技能的期望傷害。
   */
  // 取得技能冷卻時間。
  const skill1EffectsResult = getSkillEffectsResult("skill1");
  const skill2EffectsResult = getSkillEffectsResult("skill2");
  getSkillEffects("ultimate");

  // selfEffects、maximum 模式：動態計算每個行動時間點的傷害與治療。
  if (mode === "selfEffects" || mode === "maximum") {
    // 排程器會先呼叫 calculateDamage，再呼叫 calculateHealing。
    // 技能完整計算本身已同時包含傷害與治療，因此在兩個 callback 之間
    // 暫存上一筆完整結果，避免同一技能、同一狀態被完整計算兩次。
    // 空的效果歷史在排程器中可能由不同的 [] 表示，故空陣列視為相同。
    let lastSkillCalculation: {
      skillKey: ScheduledSkillKey;
      actionTime: number;
      activeEffects: NonNullable<
        Parameters<typeof calculateCharacterSkillDamage>[0]["activeEffects"]
      >;
      damageEffectHistory: RawTimedEffectV2[];
      result: ReturnType<typeof calculateSkillResult>;
    } | null = null;

    const sameDamageEffectHistory = (
      left: RawTimedEffectV2[],
      right: RawTimedEffectV2[],
    ) => left === right || (left.length === 0 && right.length === 0);

    let scheduledSkillResultCalculations = 0;
    let scheduledNormalAttackCalculations = 0;
    let healingResultReuses = 0;
    let healingFallbackCalculations = 0;

    const schedule = createSkillSchedule({
      onSearchProgress: input.onSearchProgress,
      speed,
      remainingSeconds,
      environment,
      environmentEnabled: mode === "maximum",

      normalAttackDamage: null,
      skill1Damage: null,
      skill2Damage: null,
      ultimateDamage: null,

      skill1Cooldown: skill1EffectsResult.cooldown,
      skill2Cooldown: skill2EffectsResult.cooldown,
      initialSkill1CooldownElapsedSeconds:
        input.initialSkill1CooldownElapsedSeconds,
      initialSkill2CooldownElapsedSeconds:
        input.initialSkill2CooldownElapsedSeconds,

      ultimateUses,
      ultimateGaugeMultiplier,
      ultimateGaugePerAction,

      initialEffectState,

      compactDamageEffectHistory: (history, actionTime, diagnostics) => {
        const characterElement = toDamageElementV2(character.element);
        if (!characterElement) return history;
        return compactDamageEffectHistoryForDamageV2(
          history,
          {
            time: actionTime,
            characterId: character.id,
            characterElement,
            enemyIds: enemies.map((enemy) => enemy.id),
          },
          diagnostics,
        );
      },
      getAdditionalDiagnostics: () => ({
        scheduledSkillResultCalculations,
        scheduledNormalAttackCalculations,
        healingResultReuses,
        healingFallbackCalculations,
      }),

      calculateDamage: (
        skillKey,
        actionTime,
        activeEffects,
        activeEnvironment,
        damageEffectHistory,
      ) => {
        if (skillKey === "normalAttack") {
          scheduledNormalAttackCalculations += 1;
          return calculateNormalAttack(
            activeEffects,
            activeEnvironment,
            damageEffectHistory,
            actionTime,
          );
        }

        const skillSlot = getSkillSlot(skillKey);

        if (!skillSlot) {
          lastSkillCalculation = null;
          return null;
        }

        scheduledSkillResultCalculations += 1;
        const result = calculateSkillResult(
          skillSlot,
          activeEffects,
          activeEnvironment,
          damageEffectHistory,
          actionTime,
        );
        lastSkillCalculation = {
          skillKey,
          actionTime,
          activeEffects,
          damageEffectHistory,
          result,
        };
        return getExpectedDamage(result.damage);
      },

      calculateHealing: (
        skillKey,
        actionTime,
        activeEffects,
        damageEffectHistory,
      ) => {
        const skillSlot = getSkillSlot(skillKey);

        if (!skillSlot) {
          return null;
        }

        const cached = lastSkillCalculation;
        const canReuseCachedResult = Boolean(
          cached &&
          cached.skillKey === skillKey &&
          cached.actionTime === actionTime &&
          cached.activeEffects === activeEffects &&
          sameDamageEffectHistory(
            cached.damageEffectHistory,
            damageEffectHistory,
          ),
        );
        if (canReuseCachedResult) {
          healingResultReuses += 1;
        } else {
          healingFallbackCalculations += 1;
          scheduledSkillResultCalculations += 1;
        }
        const result = canReuseCachedResult
          ? cached!.result
          : calculateSkillResult(
              skillSlot,
              activeEffects,
              environment,
              damageEffectHistory,
              actionTime,
            );

        return result.healing?.healing ?? null;
      },

      getEffectsForSkill: (skillKey) => {
        const skillSlot = getSkillSlot(skillKey);

        if (!skillSlot) {
          return [];
        }

        return getSkillEffects(skillSlot);
      },
    });

    return {
      ...schedule,
      warnings: [...new Set([...schedule.warnings, ...warnings])],
    };
  }

  // coefficient 模式：使用固定傷害及治療計算。
  const normalAttackDamage = calculateNormalAttack([]);

  const skill1CalculationResult = calculateSkillResult("skill1", []);

  const skill2CalculationResult = calculateSkillResult("skill2", []);

  const ultimateCalculationResult = calculateSkillResult("ultimate", []);

  const skill1Damage = getExpectedDamage(skill1CalculationResult.damage);

  const skill2Damage = getExpectedDamage(skill2CalculationResult.damage);

  const ultimateDamage = getExpectedDamage(ultimateCalculationResult.damage);

  // 固定模式下，各技能的治療量
  const healingValues: Record<ScheduledSkillKey, number | null> = {
    normalAttack: null,
    skill1: skill1CalculationResult.healing?.healing ?? null,
    skill2: skill2CalculationResult.healing?.healing ?? null,
    ultimate: ultimateCalculationResult.healing?.healing ?? null,
  };

  const schedule = createSkillSchedule({
    onSearchProgress: input.onSearchProgress,
    speed,
    remainingSeconds,
    environment,
    environmentEnabled: false,

    normalAttackDamage,
    skill1Damage,
    skill2Damage,
    ultimateDamage,

    skill1Cooldown: skill1EffectsResult.cooldown,
    skill2Cooldown: skill2EffectsResult.cooldown,
    initialSkill1CooldownElapsedSeconds:
      input.initialSkill1CooldownElapsedSeconds,
    initialSkill2CooldownElapsedSeconds:
      input.initialSkill2CooldownElapsedSeconds,

    ultimateUses,
    ultimateGaugeMultiplier,
    ultimateGaugePerAction,

    calculateHealing: (skillKey) => healingValues[skillKey],

    getEffectsForSkill: (skillKey) => {
      const skillSlot = getSkillSlot(skillKey);

      if (!skillSlot) {
        return [];
      }

      return getSkillEffects(skillSlot);
    },
  });
  return {
    ...schedule,
    warnings: [...new Set([...schedule.warnings, ...warnings])],
  };
}
