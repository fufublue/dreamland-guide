import type { ResolvedEffectV2, DamageElement } from './effectResolutionV2';

export type DamageAttackTypeV2 = 'physical' | 'magic';

export interface EffectModifierOptionsV2 {
    characterId: string;
    enemyId: string;
    attackType: DamageAttackTypeV2;
    characterElement: DamageElement;
}

export interface EffectModifierResultV2 {
    attackBonusPercent: number;
    elementDamageBonusPercent: number;
    criticalRateBonusPercent: number;
    criticalDamageBonusPercent: number;
    enemyDefenseReductionMultiplier: number | null;
    enemyElementResistanceReductionMultiplier: number | null;
    warnings: string[];
}

// 沿用目前傷害計算使用的實測換算表；這不是宣稱遊戲的通用公式。
const EMPIRICAL_REDUCTION_MULTIPLIERS: Record<number, number> = {
    20: 1.2491,
    30: 1.4352,
    40: 1.6714,
};

function calculatePercentMultiplier(effects: ResolvedEffectV2[]): number {
    let multiplier = 1;
    for (const effect of effects) {
        const factor = effect.action === 'increase'
            ? 1 + effect.value / 100
            : Math.max(0, 1 - effect.value / 100);
        multiplier *= factor;
    }
    return Number(((multiplier - 1) * 100).toFixed(12));
}

function calculateEmpiricalReductionMultiplier(
    effects: ResolvedEffectV2[],
): number | null {
    const reductions = effects.filter(effect => effect.action === 'decrease');
    if (reductions.length === 0) return 1;
    const strongest = Math.max(...reductions.map(effect => effect.value));
    return EMPIRICAL_REDUCTION_MULTIPLIERS[strongest] ?? null;
}

/**
 * 將新版解析結果整理成單次傷害可使用的效果數值。
 * 由 effectDamageV2 提供給普通攻擊與技能傷害共用。
 */
export function calculateEffectModifiersForDamageV2(
    effects: ResolvedEffectV2[],
    options: EffectModifierOptionsV2,
): EffectModifierResultV2 {
    const allyKey = `ally:${options.characterId}`;
    const enemyKey = `enemy:${options.enemyId}`;
    const allyEffects = effects.filter(effect => effect.recipientKey === allyKey);
    const enemyEffects = effects.filter(effect => effect.recipientKey === enemyKey);

    const attackAspect = options.attackType === 'physical'
        ? 'physicalAttack'
        : 'magicAttack';
    const defenseAspect = options.attackType === 'physical'
        ? 'physicalDefense'
        : 'magicDefense';

    const attackBonusPercent = calculatePercentMultiplier(
        allyEffects.filter(effect => effect.aspect === attackAspect),
    );
    const elementDamageBonusPercent = calculatePercentMultiplier(
        allyEffects.filter(effect =>
            effect.aspect === 'elementDamage' && effect.element === options.characterElement,
        ),
    );
    const criticalRateBonusPercent = calculatePercentMultiplier(
        allyEffects.filter(effect => effect.aspect === 'criticalRate'),
    );
    const criticalDamageBonusPercent = calculatePercentMultiplier(
        allyEffects.filter(effect => effect.aspect === 'criticalDamage'),
    );

    const enemyDefenseEffects = enemyEffects.filter(effect => effect.aspect === defenseAspect);
    const enemyResistanceEffects = enemyEffects.filter(effect =>
        effect.aspect === 'elementResistance' && effect.element === options.characterElement,
    );

    const warnings: string[] = [];
    const hasUnsupportedEnemyDefenseIncrease = enemyDefenseEffects.some(effect => effect.action === 'increase');
    const hasUnsupportedEnemyResistanceIncrease = enemyResistanceEffects.some(effect => effect.action === 'increase');
    if (hasUnsupportedEnemyDefenseIncrease) {
        warnings.push('新版已辨識敵方防禦增加效果，但目前沒有經驗證的換算倍率，暫不套用。');
    }
    if (hasUnsupportedEnemyResistanceIncrease) {
        warnings.push('新版已辨識敵方屬性抗性增加效果，但目前沒有經驗證的換算倍率，暫不套用。');
    }

    return {
        attackBonusPercent,
        elementDamageBonusPercent,
        criticalRateBonusPercent,
        criticalDamageBonusPercent,
        // 同一面向若同時存在尚未驗證換算的敵方防禦／抗性增加，保守地暫不套用該面向的任何倍率，避免只套減益造成錯誤結果。
        enemyDefenseReductionMultiplier: hasUnsupportedEnemyDefenseIncrease
            ? null
            : calculateEmpiricalReductionMultiplier(enemyDefenseEffects),
        enemyElementResistanceReductionMultiplier: hasUnsupportedEnemyResistanceIncrease
            ? null
            : calculateEmpiricalReductionMultiplier(enemyResistanceEffects),
        warnings,
    };
}
