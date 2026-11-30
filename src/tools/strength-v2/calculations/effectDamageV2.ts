import type { RawTimedEffectV2 } from './effectTimelineV2';
import type { DamageElement } from './effectResolutionV2';
import { resolveEffectsForDamageV2, toDamageElementV2 } from './effectResolutionV2';
import {
    calculateEffectModifiersForDamageV2,
    type DamageAttackTypeV2,
    type EffectModifierResultV2,
} from './effectModifiersV2';

export interface EffectDamageV2Input {
    history: RawTimedEffectV2[];
    time: number;
    characterId: string;
    characterElement: string;
    enemyIds: string[];
    attackType: DamageAttackTypeV2;
    enemyId: string;
}

export interface EffectDamageV2Result {
    modifiers: EffectModifierResultV2 | null;
    warnings: string[];
    element: DamageElement | null;
}

// 同一場排程會以相同效果歷史、時間及目標反覆計算不同技能。
// 歷史陣列採不可變方式傳遞，因此可依陣列身分快取解析結果。
// WeakMap 不會延長已淘汰效果歷史的生命週期。
const effectDamageResultCache = new WeakMap<
    RawTimedEffectV2[],
    Map<string, EffectDamageV2Result>
>();

/**
 * 以完整原始效果歷史，解析指定角色對指定敵人的傷害效果。
 * 全體／單體目標在 resolver 內按實際 enemyId 展開；角色元素只接受自身對應的七種屬性效果。
 */
export function getEffectDamageModifiersV2(
    input: EffectDamageV2Input,
): EffectDamageV2Result {
    const cacheKey = JSON.stringify([
        input.time,
        input.characterId,
        input.characterElement,
        input.enemyIds,
        input.attackType,
        input.enemyId,
    ]);
    let historyCache = effectDamageResultCache.get(input.history);
    if (!historyCache) {
        historyCache = new Map<string, EffectDamageV2Result>();
        effectDamageResultCache.set(input.history, historyCache);
    }
    const cached = historyCache.get(cacheKey);
    if (cached) return cached;

    const element = toDamageElementV2(input.characterElement);
    if (!element) {
        const result = {
            modifiers: null,
            element: null,
            warnings: [`角色屬性「${input.characterElement}」無法辨識，新版屬性傷害／抗性效果暫不套用。`],
        };
        historyCache.set(cacheKey, result);
        return result;
    }

    const resolved = resolveEffectsForDamageV2(input.history, {
        time: input.time,
        characterId: input.characterId,
        characterElement: element,
        enemyIds: input.enemyIds,
    });

    const modifiers = calculateEffectModifiersForDamageV2(resolved.effects, {
        characterId: input.characterId,
        enemyId: input.enemyId,
        attackType: input.attackType,
        characterElement: element,
    });

    const result = {
        modifiers,
        element,
        warnings: [...resolved.warnings, ...modifiers.warnings],
    };
    historyCache.set(cacheKey, result);
    return result;
}
