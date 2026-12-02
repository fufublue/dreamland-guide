
import type { EngineCharacter } from '../../../engine/types/character'

import type {
    CharacterCombatStats,
    MaximumModeEnvironment,
    StrengthCalculationMode,
    StrengthEnemySettings,
    StrengthSkillKey,
    SkillDamageResult,
    SkillLevelType,
} from '../types'

import { calculateSkillDamage } from './damage'
import { getEffectiveTalentNode } from './talent'
import { calculatePanelDamageBonusPercent } from './damageBonuses'
import type { RawTimedEffectV2 } from './effectTimelineV2'
import { getEffectDamageModifiersV2 } from './effectDamageV2'
import type { TalentNodeSelection } from '../types'
import {
    calculateAttackBonusPercent,
    calculateAttributeDamageBonusPercent,
    calculateCriticalRateBonusPercent,
    calculateCriticalDamageBonusPercent,
    calculateEnemyDefenseReductionMultiplier,
    calculateEnemyAttributeResistanceReductionMultiplier,
    getEnemyDefenseReductionModifiers,
    getModifiersForEnemy,
    convertTimedEffectsToModifiers,
} from './effectModifiers'

import type { TimedEffect } from './effectTimeline'

type ElementRelation =
    Parameters<typeof calculateSkillDamage>[0]['elementRelation']

type DamageSkillKey =
    Parameters<typeof calculateSkillDamage>[0]['skillKey']

export interface CharacterNormalAttackDamageInput {
    character: EngineCharacter
    selectedNode: TalentNodeSelection
    normalAttackLevel: SkillLevelType
    /** 使用百分比輸入時，轉回小數字串覆寫普通攻擊倍率。 */
    coefficientOverride?: string
    stats: CharacterCombatStats

    // 普通攻擊只會攻擊第一隻敵人
    // 沒有敵人時為 null
    enemy: StrengthEnemySettings | null

    elementRelation: ElementRelation
    mode: StrengthCalculationMode
    environment: MaximumModeEnvironment
    activeEffects?: TimedEffect[]
    /** 新版傷害效果原始歷史；有提供時優先使用新版解析結果。 */
    damageEffectHistory?: RawTimedEffectV2[]
    actionTime?: number

    // 武器傷害加成使用小數格式；掛件傷害特性使用百分點
    weaponDamageBonus?: number | null
    hangingTraitDamageBonus?: number | null

    // 角色滿突破傷害特性，使用百分點格式（例如 10 代表 10%）
    breakthroughTraitDamageBonus?: number | null
}

export interface CharacterNormalAttackDamageResult {
  skillKey: StrengthSkillKey;
  coefficient: number | null;
  damage: SkillDamageResult;
  enemy: StrengthEnemySettings | null;
  warnings: string[];
}

// 取得角色對應的攻擊力
function getCharacterAttack(
    character: EngineCharacter,
    stats: CharacterCombatStats,
): number | null {
    if (character.attackType === 'physical') {
        return stats.physicalAttack
    }

    if (character.attackType === 'magic') {
        return stats.magicAttack
    }

    return null
}

// 彙總面板傷害加成；掛件特性與突破特性已是百分點，只有武器使用小數格式。
function getAdditionalDamageBonusPercent(
    weaponDamageBonus: number | null | undefined,
    hangingTraitDamageBonus: number | null | undefined,
    breakthroughTraitDamageBonus: number | null | undefined,
    attributeBoost: number | null | undefined,
): number {
    return calculatePanelDamageBonusPercent({
        weaponDamageBonus,
        hangingTraitDamageBonus,
        breakthroughTraitDamageBonus,
        attributeBoost,
    });
}

// 建立沒有傷害數值的結果
function createEmptyDamageResult(
    coefficient: number | null,
    warnings: string[] = [],
): SkillDamageResult {
    return {
        skillKey: 'normalAttack' as DamageSkillKey,
        coefficient,
        normalDamage: null,
        criticalDamage: null,
        expectedDamage: null,
        criticalRate: null,
        warnings,
    }
}

// 計算普通攻擊傷害
export function calculateCharacterNormalAttackDamage(
    input: CharacterNormalAttackDamageInput,
): CharacterNormalAttackDamageResult {
    const {
        character,
        selectedNode,
        normalAttackLevel,
        coefficientOverride,
        stats,
        enemy,
        elementRelation,
        mode,
        environment,
        activeEffects = [],
        damageEffectHistory,
        actionTime = 0,
        weaponDamageBonus,
        hangingTraitDamageBonus,
        breakthroughTraitDamageBonus,
    } = input

    const warnings: string[] = []
   
    // 取得角色實際可計算的天賦節點
    const effectiveNode = getEffectiveTalentNode(
        character,
        selectedNode,
    )

    // 取得普通攻擊倍率
    const parsedOverride = coefficientOverride === undefined || coefficientOverride.trim() === ""
        ? null
        : Number(coefficientOverride)
    const rawCoefficient = parsedOverride !== null && Number.isFinite(parsedOverride)
        ? parsedOverride
        : character.normalAttack[normalAttackLevel]

    // 天賦 6：普通攻擊倍率增加 0.10
    const talent6Bonus =
        effectiveNode >= 6 ? 0.10 : 0

    // Engine 的普通攻擊倍率是小數，轉成百分比
    const coefficient =
        Number.isFinite(rawCoefficient) &&
            rawCoefficient >= 0
            ? (rawCoefficient + talent6Bonus) * 100
            : null

    // 沒有敵人時，仍然保留普通攻擊倍率
    if (!enemy) {
        warnings.push(
            `${character.name}目前沒有可攻擊的敵人。`,
        )

        return {
          skillKey: "normalAttack",
          coefficient,
          enemy,
          damage: createEmptyDamageResult(coefficient, warnings),
          warnings,
        };
    }

    if (talent6Bonus > 0) {
        warnings.push(
            '已套用天賦 6：普通攻擊倍率增加 0.10。',
        )
    }

    // 取得角色攻擊力
    const attack = getCharacterAttack(character, stats)

    if (attack === null) {
        warnings.push(
            `${character.name}缺少有效的攻擊類型或對應攻擊力。`,
        )
    }

    // 只在角色自帶增減益模式計算角色自身效果
    const useV2DamageEffects = damageEffectHistory !== undefined
    const activeModifiers = useV2DamageEffects
        ? []
        : getModifiersForEnemy(
            convertTimedEffectsToModifiers(activeEffects),
            enemy.id,
        )

    // 計算目前優先目標受到的敵方防禦降低倍率
    // 未指定元素的通用「屬性抗性降低」暫時沿用舊版環境效果語意，避免在未確認前改變既有功能。
    const genericResistanceModifiers = useV2DamageEffects
        ? getModifiersForEnemy(
            convertTimedEffectsToModifiers(activeEffects).filter(item => item.attribute === '屬性抗性'),
            enemy.id,
        )
        : []
    const genericResistanceHasIncrease = genericResistanceModifiers.some(item => item.action === 'increase')
    const genericResistanceMultiplier = useV2DamageEffects
        ? genericResistanceHasIncrease
            ? null
            : calculateEnemyAttributeResistanceReductionMultiplier(genericResistanceModifiers)
        : 1
    if (genericResistanceMultiplier === null) {
        warnings.push('通用屬性抗性降低效果倍率尚未建立，暫未套用。')
    }

    const enemyDefenseReductionModifiers =
        !useV2DamageEffects && (mode === 'selfEffects' || mode === 'maximum') && character.attackType
            ? getEnemyDefenseReductionModifiers(
                activeModifiers,
                character.attackType,
            )
            : []

    const enemyDefenseReductionMultiplier =
        !useV2DamageEffects && (mode === 'selfEffects' || mode === 'maximum') && character.attackType
            ? calculateEnemyDefenseReductionMultiplier(
                activeModifiers,
                character.attackType,
            )
            : 1
    const enemyAttributeResistanceReductionMultiplier =
        mode === 'selfEffects' || mode === 'maximum'
            ? calculateEnemyAttributeResistanceReductionMultiplier(activeModifiers)
            : 1

    if (
        enemyDefenseReductionModifiers.length > 0 &&
        enemyDefenseReductionMultiplier === null
    ) {
        warnings.push(
            '敵方防禦降低效果的倍率尚未建立，暫未套用。',
        )
    }

    if (enemyAttributeResistanceReductionMultiplier === null) {
        warnings.push('敵方屬性抗性降低效果倍率尚未建立，暫未套用。')
    }

    const attackBonusPercent =
        !useV2DamageEffects && (mode === 'selfEffects' || mode === 'maximum') && character.attackType
            ? calculateAttackBonusPercent(
                activeModifiers,
                character.attackType,
            )
            : 0

    const attributeDamageBonusPercent =
        !useV2DamageEffects && (mode === 'selfEffects' || mode === 'maximum')
            ? calculateAttributeDamageBonusPercent(activeModifiers)
            : 0

    // 計算角色自身的暴擊率及暴擊傷害增減益
    const criticalRateBonusPercent =
        !useV2DamageEffects && (mode === 'selfEffects' || mode === 'maximum')
            ? calculateCriticalRateBonusPercent(activeModifiers)
            : 0

    const criticalDamageBonusPercent =
        !useV2DamageEffects && (mode === 'selfEffects' || mode === 'maximum')
            ? calculateCriticalDamageBonusPercent(activeModifiers)
            : 0

    const v2EffectResult = useV2DamageEffects &&
        (mode === 'selfEffects' || mode === 'maximum') &&
        character.attackType
        ? getEffectDamageModifiersV2({
            history: damageEffectHistory ?? [],
            time: actionTime,
            characterId: character.id,
            characterElement: character.element,
            enemyIds: [enemy.id],
            attackType: character.attackType,
            enemyId: enemy.id,
        })
        : null
    if (v2EffectResult) warnings.push(...v2EffectResult.warnings)

    // 彙總武器、掛件及角色滿突破特性傷害加成
    const additionalDamageBonusPercent =
        getAdditionalDamageBonusPercent(
            weaponDamageBonus,
            hangingTraitDamageBonus,
            breakthroughTraitDamageBonus,
            stats.attributeBoost,
        )

    // 普通攻擊固定攻擊第一隻敵人
    const damage = calculateSkillDamage({
        skillKey: 'normalAttack' as DamageSkillKey,
        stats,
        attack,
        attackType: character.attackType ?? null,
        coefficient,
        enemy,
        elementRelation,
        mode,
        environment,
        attackBonusPercent: v2EffectResult?.modifiers?.attackBonusPercent ?? attackBonusPercent,
        attributeDamageBonusPercent: v2EffectResult?.modifiers?.elementDamageBonusPercent ?? attributeDamageBonusPercent,
        additionalDamageBonusPercent: additionalDamageBonusPercent,
        criticalRateBonusPercent: v2EffectResult?.modifiers?.criticalRateBonusPercent ?? criticalRateBonusPercent,
        criticalDamageBonusPercent: v2EffectResult?.modifiers?.criticalDamageBonusPercent ?? criticalDamageBonusPercent,
        enemyDefenseReductionMultiplier: v2EffectResult
            ? (v2EffectResult.modifiers?.enemyDefenseReductionMultiplier ?? 1) *
              (v2EffectResult.modifiers?.enemyElementResistanceReductionMultiplier ?? 1) *
              (genericResistanceMultiplier ?? 1)
            : (enemyDefenseReductionMultiplier ?? 1) *
              (enemyAttributeResistanceReductionMultiplier ?? 1),
    })

    warnings.push(...damage.warnings)

    return {
      skillKey: "normalAttack",
      coefficient,
      enemy,
      damage,
      warnings: [...new Set(warnings)],
    };
}
