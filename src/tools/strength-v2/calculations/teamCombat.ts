import type { EngineCharacter } from "../../../engine/types/character";
import type { EngineEffect } from "../../../engine/types/effect";
import type {
  CharacterCombatStats,
  MaximumModeEnvironment,
  StrengthCalculationMode,
  StrengthEnemySettings,
  SkillLevelType,
  TalentNodeSelection,
} from "../types";
import type { SkillSlot } from "./effects";
import { getSkillEffectsWithTalent } from "./effects";
import { calculateCharacterNormalAttackDamage } from "./normalAttackDamage";
import { calculateCharacterSkillDamage } from "./skillDamage";
import {
  applyEffectsAtCast,
  createInitialEffectTimelineState,
  getActiveEffectsAtTime,
  type EffectTimelineState,
} from "./effectTimeline";
import { parseCooldownSeconds } from "./ranking";
import { getBreakthroughUltimateGaugeMultiplier } from "./breakthroughTrait";
import type { RawTimedEffectV2 } from "./effectTimelineV2";
import {
  createTeamSchedule,
  type TeamActionOption,
  type TeamMemberScheduleInput,
  type TeamSkillKey,
  type TeamScheduleResult,
} from "./teamSchedule";

type ElementRelation = Parameters<
  typeof calculateCharacterSkillDamage
>[0]["elementRelation"];
type SkillLevel = Parameters<
  typeof calculateCharacterSkillDamage
>[0]["skillLevel"];

const ELEMENT_COUNTER: Record<string, string> = {
  水: "火",
  火: "風",
  風: "地",
  地: "雷",
  雷: "水",
  光: "暗",
  暗: "光",
};

function normalizeElement(value: string | null | undefined): string {
  return (value ?? "").trim().replace(/屬性$/, "");
}

/** 依夢樂園屬性克制關係判斷角色攻擊 BOSS 的屬性倍率。 */
export function getTeamElementRelation(
  attackerElement: string | null | undefined,
  enemyElement: string | null | undefined,
): ElementRelation {
  const attacker = normalizeElement(attackerElement);
  const enemy = normalizeElement(enemyElement);
  if (!attacker || !enemy) return "neutral";
  if (ELEMENT_COUNTER[attacker] === enemy) return "advantage";
  if (ELEMENT_COUNTER[enemy] === attacker) return "disadvantage";
  return "neutral";
}

/**
 * 單一隊員在疊分樂模擬中的傷害計算設定。
 * 此設定只供本次模擬使用，不會回寫 EngineCharacter 或角色資料庫。
 */
export interface TeamCombatMemberConfig {
  character: EngineCharacter;
  normalAttackLevel: SkillLevelType;
  skill1Level: SkillLevel;
  skill2Level: SkillLevel;
  ultimateLevel: SkillLevel;
  skillCoefficientOverrides?: Partial<Record<SkillSlot, string>>;
  normalAttackCoefficientOverride?: string;
  selectedNode: TalentNodeSelection;
  stats: CharacterCombatStats;
  elementRelation: ElementRelation;
  mode: StrengthCalculationMode;
  environment: MaximumModeEnvironment;
  weaponDamageBonus?: number | null;
  hangingTraitDamageBonus?: number | null;
  breakthroughTraitDamageBonus?: number | null;
  breakthroughTraitHealingBonus?: number | null;
  hangingTraitHealingBonus?: number | null;
  treatSelfHpConditionAsMet?: boolean;
  skill1PreCastSeconds?: number | null;
  skill2PreCastSeconds?: number | null;
}

export interface TeamCombatSharedState {
  /** 三名角色共用同一份效果時間軸。 */
  timeline: EffectTimelineState;
  /** 新版傷害效果歷史沿用既有效果解析引擎。 */
  damageEffectHistory: RawTimedEffectV2[];
}

export interface TeamCombatActionOption extends TeamActionOption<TeamCombatSharedState> {
  skillKey: TeamSkillKey;
  healing: number;
  /** 供戰鬥紀錄及檢視面板顯示技能附帶效果。 */
  appliedEffects: EngineEffect[];
  warnings: string[];
}

export interface TeamCombatContext {
  members: TeamMemberScheduleInput[];
  configs: Record<string, TeamCombatMemberConfig>;
  enemies: StrengthEnemySettings[];
  /** 本次攻擊目標的屬性；疊分樂模擬由 BOSS 設定傳入。 */
  enemyElement?: string | null;
  initialSharedState?: TeamCombatSharedState;
}

export function createInitialTeamCombatSharedState(): TeamCombatSharedState {
  const timeline = createInitialEffectTimelineState()[0];
  return {
    timeline,
    damageEffectHistory: timeline.damageEffectHistory ?? [],
  };
}

function getSkillConfig(
  config: TeamCombatMemberConfig,
  key: Exclude<TeamSkillKey, "normalAttack">,
) {
  if (key === "skill1")
    return { slot: "skill1" as const, level: config.skill1Level };
  if (key === "skill2")
    return { slot: "skill2" as const, level: config.skill2Level };
  return { slot: "ultimate" as const, level: config.ultimateLevel };
}

function withHistory(
  state: EffectTimelineState,
  history: RawTimedEffectV2[],
): EffectTimelineState {
  return { ...state, damageEffectHistory: history };
}

/**
 * 依照目前共用效果狀態，計算指定隊員四種技能的可行動選項。
 * 傷害先以同一個時間點的 activeEffects + 新版 damageEffectHistory 計算，
 * 技能傷害結算後才把該技能的確定效果加入共用時間軸。
 */
export function getTeamCombatActionOptions(
  member: TeamMemberScheduleInput,
  _slot: number,
  actionTime: number,
  sharedState: TeamCombatSharedState,
  _ultimateGauge: number,
  context: TeamCombatContext,
): TeamCombatActionOption[] {
  const config = context.configs[member.id];
  if (!config) return [];

  const activeEffects = getActiveEffectsAtTime(
    sharedState.timeline,
    actionTime,
  );
  const elementRelation = context.enemyElement
    ? getTeamElementRelation(config.character.element, context.enemyElement)
    : config.elementRelation;
  const history = sharedState.damageEffectHistory;
  const options: TeamCombatActionOption[] = [];

  const normal = calculateCharacterNormalAttackDamage({
    character: config.character,
    normalAttackLevel: config.normalAttackLevel,
    coefficientOverride: config.normalAttackCoefficientOverride,
    selectedNode: config.selectedNode,
    stats: config.stats,
    enemy: context.enemies[0] ?? null,
    elementRelation,
    mode: config.mode,
    environment: config.environment,
    activeEffects,
    damageEffectHistory: history,
    actionTime,
    weaponDamageBonus: config.weaponDamageBonus,
    hangingTraitDamageBonus: config.hangingTraitDamageBonus,
    breakthroughTraitDamageBonus: config.breakthroughTraitDamageBonus,
  });
  options.push({
    skillKey: "normalAttack",
    damage: normal.damage.expectedDamage ?? 0,
    healing: 0,
    nextSharedState: sharedState,
    available: normal.damage.expectedDamage !== null,
    appliedEffects: [],
    warnings: normal.warnings,
  });

  (["skill1", "skill2", "ultimate"] as const).forEach((key) => {
    const skill = getSkillConfig(config, key);
    const skillEffectsResult = getSkillEffectsWithTalent(
      config.character,
      skill.slot,
      skill.level,
      config.selectedNode,
    );

    // 敵方單體效果預設套用到目前攻擊目標（敵人列表第一位即當前目標）。
    // 全體效果不指定敵人 ID，保留對所有敵人生效的語意。
    const currentTargetEnemyId = context.enemies[0]?.id ?? null;
    const targetedSkillEffects = skillEffectsResult.effects.map((effect) => {
      if (
        effect.targetSide === "enemy" &&
        effect.range !== "all" &&
        !effect.targetEnemyId &&
        currentTargetEnemyId
      ) {
        return { ...effect, targetEnemyId: currentTargetEnemyId };
      }
      return effect;
    });
    const targetedSkillEffectsResult = {
      ...skillEffectsResult,
      effects: targetedSkillEffects,
    };

    const result = calculateCharacterSkillDamage({
      character: config.character,
      skillSlot: skill.slot,
      skillLevel: skill.level,
      coefficientOverride: config.skillCoefficientOverrides?.[skill.slot],
      selectedNode: config.selectedNode,
      stats: config.stats,
      enemies: context.enemies,
      elementRelation,
      mode: config.mode,
      environment: config.environment,
      activeEffects,
      damageEffectHistory: history,
      actionTime,
      weaponDamageBonus: config.weaponDamageBonus,
      hangingTraitDamageBonus: config.hangingTraitDamageBonus,
      breakthroughTraitDamageBonus: config.breakthroughTraitDamageBonus,
      breakthroughTraitHealingBonus: config.breakthroughTraitHealingBonus,
      hangingTraitHealingBonus: config.hangingTraitHealingBonus,
      treatSelfHpConditionAsMet: config.treatSelfHpConditionAsMet,
      skillEffectsResult: targetedSkillEffectsResult,
    });

    const applied = applyEffectsAtCast(
      [sharedState.timeline],
      targetedSkillEffects,
      actionTime,
    );
    const nextTimeline = applied.states[0] ?? sharedState.timeline;
    const nextSharedState: TeamCombatSharedState = {
      timeline: withHistory(
        nextTimeline,
        nextTimeline.damageEffectHistory ?? history,
      ),
      damageEffectHistory: nextTimeline.damageEffectHistory ?? history,
    };

    options.push({
      skillKey: key,
      damage: result.damage.expectedDamage ?? 0,
      healing: result.healing?.healing ?? 0,
      nextSharedState,
      available:
        result.damage.expectedDamage !== null ||
        (result.healing?.healing ?? 0) > 0 ||
        skillEffectsResult.effects.length > 0,
      appliedEffects: targetedSkillEffects,
      warnings: [
        ...result.warnings,
        ...skillEffectsResult.warnings,
        ...applied.warnings,
      ],
    });
  });

  return options;
}

/** 從角色技能資料取得一、二技能冷卻，供共用排程器使用。 */
export function createTeamMemberScheduleInput(
  config: TeamCombatMemberConfig,
  initialUltimateGauge = 0,
  precast: {
    skill1PreCastSeconds?: number | null;
    skill2PreCastSeconds?: number | null;
  } = {},
): TeamMemberScheduleInput {
  const skill1 = getSkillEffectsWithTalent(
    config.character,
    "skill1",
    config.skill1Level,
    config.selectedNode,
  );
  const skill2 = getSkillEffectsWithTalent(
    config.character,
    "skill2",
    config.skill2Level,
    config.selectedNode,
  );
  const speed = config.stats.speed;
  return {
    id: config.character.id,
    name: config.character.name,
    speed: speed ?? 0,
    initialUltimateGauge,
    ultimateGaugeGain: {
      normalAttack: 1000,
      skill1: 1000,
      skill2: 1000,
    },
    ultimateGaugeMultiplier: getBreakthroughUltimateGaugeMultiplier(
      config.character.maxBreakthroughTrait,
    ),
    initialSkill1CooldownElapsedSeconds: precast.skill1PreCastSeconds ?? null,
    initialSkill2CooldownElapsedSeconds: precast.skill2PreCastSeconds ?? null,
    skill1CooldownSeconds: parseCooldownSeconds(skill1.cooldown),
    skill2CooldownSeconds: parseCooldownSeconds(skill2.cooldown),
  };
}

/** 便於 UI 將初始化狀態傳入排程器。 */
export function getTeamCombatInitialState(
  context: TeamCombatContext,
): TeamCombatSharedState {
  return context.initialSharedState ?? createInitialTeamCombatSharedState();
}

/**
 * 執行三人共用排程。這是純計算入口，不會修改角色資料或其他計算器狀態。
 * 目前行動選擇仍採用第一階段的當下傷害優先策略，尚非全域最高分搜尋。
 */
export function simulateTeamCombat(
  context: TeamCombatContext,
  remainingSeconds: number,
): TeamScheduleResult<TeamCombatSharedState> {
  const members =
    context.members.length > 0
      ? context.members
      : Object.values(context.configs).map((config) =>
          createTeamMemberScheduleInput(config),
        );
  const initialSharedState = getTeamCombatInitialState(context);

  return createTeamSchedule<TeamCombatSharedState>({
    members,
    remainingSeconds,
    initialSharedState,
    getActionOptions: (member, slot, actionTime, sharedState, ultimateGauge) =>
      getTeamCombatActionOptions(
        member,
        slot,
        actionTime,
        sharedState,
        ultimateGauge,
        context,
      ) as TeamActionOption<TeamCombatSharedState>[],
  });
}
