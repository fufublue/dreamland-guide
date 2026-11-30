/**
 * 將面板傷害加成來源統一換算成百分點並加總。
 * weaponDamageBonus 使用小數（0.07 = 7%）；其餘來源均使用百分點。
 * 掛件傷害特性（15/10/8/5）不是小數，不能再乘 100。
 * 永久天賦 attributeBoost 也屬於面板傷害加成桶。
 */
export interface PanelDamageBonusInput {
    weaponDamageBonus?: number | null;
    hangingTraitDamageBonus?: number | null;
    breakthroughTraitDamageBonus?: number | null;
    attributeBoost?: number | null;
}

function finiteOrZero(value: number | null | undefined): number {
    return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

export function calculatePanelDamageBonusPercent(
    input: PanelDamageBonusInput,
): number {
    return (
        finiteOrZero(input.weaponDamageBonus) * 100 +
        finiteOrZero(input.hangingTraitDamageBonus) +
        finiteOrZero(input.breakthroughTraitDamageBonus) +
        finiteOrZero(input.attributeBoost)
    );
}
