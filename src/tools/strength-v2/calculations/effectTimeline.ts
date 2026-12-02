/*
第二種模式需要的「效果時間軸核心」：追蹤效果持續時間、發動機率、同類效果覆蓋，以及機率狀態合併。它不會自行計算傷害，也不會改動另外兩種計算模式
它會負責：
1. 效果觸發：強度計算只套用未標示機率或明確 100% 的效果；有機率的有害狀態不納入。
2. 效果持續：從技能施放時開始計算持續時間。
3. 效果覆蓋：同類效果不相加，幅度取較高者，持續時間採後施放效果的時間。
4. 機率合併：完全相同的效果狀態合併，避免不必要的分支膨脹。
技能施放時的效果判定。多效果獨立機率分支。效果持續時間。同類效果覆蓋與刷新。相同狀態合併及機率加總。各時間點的期望效果狀態。

第二步：時間軸的資料設計
資料	用途
probability	這個狀態發生的機率
activeEffects	目前有效的效果
groupKey	判斷是否屬於同類效果
magnitude	效果幅度
startTime	效果開始時間
expiresAt	效果到期時間

有持續時間：從技能施放時開始生效，直到持續時間結束。
即時效果：例如治療、清除及必殺值增加，不加入持續中的效果清單。
其他沒有持續時間或無法辨識持續時間的效果：暫不加入時間軸，並留下警告。
有發動機率：仍依照每次技能施放獨立判定的機率期望值處理。
沒有標示發動機率：依照先前確認的規則，視為 100%。
會保留每個效果的原始 EngineEffect 資料，不急著把「小幅」「中幅」等文字轉成數值，避免尚未確認的效果幅度被錯誤計算

實作時會遵守三個重要原則：
1. 效果獨立分支：同一技能的不同效果，各自依發動機率建立分支，並合併完全相同的狀態。
2. 覆蓋與刷新分開處理：成功發動後，效果幅度取新舊較高者，但持續時間一律採新效果的時間。
3. 到期時間採包含邊界：效果到期時間等於當前施放時間時，仍參與當次效果判定及傷害計算。
另外，我會讓這個模組只負責效果時間軸及機率狀態，不直接修改角色能力值。
後續再由傷害計算模組讀取時間軸結果，這樣比較容易維護，也能避免影響第一、第三種模式。

這個版本先完成的功能
- 每次技能施放都重新判定發動機率。
- 未標示機率時視為 100%。
- 同一技能的不同效果獨立判定。
- 同類效果不相加，幅度取較高者。
- 新效果成功發動時，重新計算持續時間。
- 不同效果可以同時存在。
- 效果到期與施放同時發生時，保留到當次傷害計算結束。
- 完全相同的機率狀態會合併。
目前還沒有把效果轉換成攻擊力、暴擊率或敵方防禦的實際數值變化。 這是刻意保留的，下一階段才會將時間軸接到傷害計算，避免混淆效果追蹤與能力值計算。
*/


import type { EngineEffect } from '../../../engine/types/effect';
import type { RawTimedEffectV2 } from './effectTimelineV2';
import { getDamageEffectHistoryStateKeyV2 } from './effectTimelineV2';
import { isDamageEffectV2 } from './effectResolutionV2';

/**
 * 時間軸中的單一效果。
 *
 * expiresAt:
 * - number：效果到期時間（秒）
 * - null：沒有到期時間，視為持續有效。
 *   正常透過 applyEffectsAtCast 加入的效果，
 *   必須先通過持續時間檢查。
 *
 * magnitudeValue：
 * - 用於比較同類效果的數值
 * - 不會直接取代 EngineEffect 原始資料
 */
export type TimedEffect = {
    effect: EngineEffect;
    effectKey: string;
    appliedAt: number;
    expiresAt: number | null;
    magnitudeValue: number | null;
};

/**
 * 一種可能的效果狀態。
 *
 * probability 代表這種狀態發生的機率。
 */
export type EffectTimelineState = {
    activeEffects: TimedEffect[];
    /** 新版傷害效果的原始歷史；不因單筆原始到期時間到達而刪除。 */
    damageEffectHistory?: RawTimedEffectV2[];
    probability: number;
};

/**
 * 套用效果後的結果。
 */
export type EffectTimelineResult = {
    states: EffectTimelineState[];
    warnings: string[];
};

/**
 * 過濾不可變時間軸陣列；只有真的移除項目時才配置新陣列。
 * 呼叫端若接著要原地套用效果，必須先做 copy-on-write。
 */
function filterArrayPreservingIdentity<T>(
    items: T[],
    predicate: (item: T) => boolean,
): T[] {
    let filtered: T[] | null = null;
    for (let index = 0; index < items.length; index += 1) {
        const item = items[index];
        if (predicate(item)) {
            if (filtered) filtered.push(item);
        } else if (!filtered) {
            filtered = items.slice(0, index);
        }
    }
    return filtered ?? items;
}

/**
 * 建立初始時間軸狀態。
 */
export function createInitialEffectTimelineState(): EffectTimelineState[] {
    return [
        {
            activeEffects: [],
            damageEffectHistory: [],
            probability: 1,
        },
    ];
}

/**
 * 取得百分比數值。
 *
 * 例如：
 * "20%" -> 20
 * "小幅20%" -> 20
 */
function parsePercent(value: string | null | undefined): number | null {
    if (!value) return null;

    const match = value.match(/-?\d+(?:\.\d+)?/);

    if (!match) return null;

    const result = Number(match[0]);

    return Number.isFinite(result) ? result : null;
}

/**
 * 取得效果發動機率。
 *
 * 未標示機率時，視為 100%。
 * 有標示但無法解析時，回傳 null。
 */
function parseEffectChance(
    chance: string | null | undefined,
): number | null {
    if (!chance || !chance.trim()) {
        return 1
    }

    const value = parsePercent(chance)

    if (value === null) {
        return null
    }

    return Math.max(0, Math.min(100, value)) / 100
}
/**
 * 將持續時間轉換成秒數。
 *
 * 支援：
 * - 10秒
 * - 10 秒
 * - 1分鐘
 * - 1.5分鐘
 *
 * 沒有填寫持續時間時回傳 null。
 * 無法辨識的非空文字也回傳 null，但會另外產生警告。
 */
function parseDuration(
    duration: string | null | undefined,
): {
    seconds: number | null;
    invalid: boolean;
} {
    if (!duration || !duration.trim()) {
        return {
            seconds: null,
            invalid: true,
        };
    }

    const normalized = duration.trim();

    const match = normalized.match(
        /(\d+(?:\.\d+)?)\s*(秒|分鐘|分)/,
    );

    if (!match) {
        return {
            seconds: null,
            invalid: true,
        };
    }

    const value = Number(match[1]);

    if (!Number.isFinite(value) || value < 0) {
        return {
            seconds: null,
            invalid: true,
        };
    }

    const unit = match[2];

    return {
        seconds: unit === '秒' ? value : value * 60,
        invalid: false,
    };
}

// 不需要進入持續效果時間軸的即時效果
function isNonTimelineEffect(effect: EngineEffect): boolean {
    const text = effect.originalText || '';

    return (
        /回血|治療|清除|必殺值|立即退場/.test(text) ||
        /自身生命\d+%以上/.test(text)
    );
}

/**
 * 判斷是否為「清除全體狀態下降」這種廣域清除效果。
 * 只針對明確解析成 clear + 狀態下降的效果，避免改變既有單項清除規則。
 */
function isClearAllStatusDownEffect(effect: EngineEffect): boolean {
    return (
        effect.action === 'clear' &&
        /狀態下降/.test(effect.attribute || effect.originalText || '')
    );
}

/**
 * 判斷一項既有效果是否屬於指定清除效果可移除的負面效果。
 * - 能力下降：action = decrease
 * - 有害狀態：控制效果或持續傷害
 * - 清除我方時，包含作用於我方全體及自身的效果
 * - 不移除正面增益，也不移除敵方效果
 */
function shouldRemoveByStatusDownClear(
    activeEffect: TimedEffect,
    clearEffect: EngineEffect,
): boolean {
    const targetMatches =
        clearEffect.targetSide === 'ally'
            ? activeEffect.effect.targetSide === 'ally' ||
              activeEffect.effect.targetSide === 'self'
            : clearEffect.targetSide === 'self'
                ? activeEffect.effect.targetSide === 'self'
                : false;

    if (!targetMatches) return false;

    const effect = activeEffect.effect;
    const isAttributeDecrease = effect.action === 'decrease';
    const isHarmfulStatus =
        effect.category === 'control' ||
        effect.category === 'damageOverTime' ||
        (
            effect.category === 'special' &&
            /有害狀態/.test(effect.attribute || effect.originalText || '')
        );

    return isAttributeDecrease || isHarmfulStatus;
}

/** 成功發動廣域狀態清除後，移除符合條件的既有效果。 */
function applySuccessfulStatusDownClear(
    state: EffectTimelineState,
    clearEffect: EngineEffect,
): EffectTimelineState {
    const clearTargetsAlly = clearEffect.targetSide === 'ally';
    const clearTargetsSelf = clearEffect.targetSide === 'self';
    return {
        ...state,
        activeEffects: filterArrayPreservingIdentity(
            state.activeEffects,
            item => !shouldRemoveByStatusDownClear(item, clearEffect),
        ),
        damageEffectHistory: state.damageEffectHistory
            ? filterArrayPreservingIdentity(state.damageEffectHistory, record => {
                const targetMatches = clearTargetsAlly
                    ? record.effect.targetSide === 'ally' || record.effect.targetSide === 'self'
                    : clearTargetsSelf && record.effect.targetSide === 'self';
                return !(targetMatches && record.effect.action === 'decrease');
            })
            : state.damageEffectHistory,
    };
}

/**
 * 判斷兩個效果是否屬於同一類。
 *
 * 依照效果種類建立共用群組：物攻、魔攻、屬性傷害、物防、魔防及各屬性抗性分開處理。
 * 這些已確認需要共用覆蓋規則的效果，不因來源或範圍標記不同而拆成不同群組。
 * 其他效果仍保留目標、範圍、動作、分類及屬性作為識別條件。
 */
export function getEffectTimelineGroupKey(effect: EngineEffect): string {
    const attribute = effect.attribute || effect.category;

    // 敵人開場的物防／魔防下降，必須與角色技能對同一敵人施加的降防
    // 使用相同群組，讓排程器能比較「敵人原有中幅降防」與「角色大幅降防」。
    // 其他開場效果仍保留獨立群組，避免意外與角色效果互相覆蓋。
    if (
        effect.id.startsWith("enemy-opening-") &&
        effect.category === "defense" &&
        effect.action === "decrease"
    ) {
        if (attribute === "物防") {
            return `defense|decrease|physicalDefense|${effect.targetEnemyId ?? "all"}`;
        }
        if (attribute === "魔防") {
            return `defense|decrease|magicDefense|${effect.targetEnemyId ?? "all"}`;
        }
    }
    if (effect.id.startsWith("enemy-opening-")) {
        return `enemy-opening|${effect.targetEnemyId ?? "unknown"}|${effect.action}|${attribute}`;
    }

    // 使用者新增的自訂環境列各自保留時間軸，不因同類效果而互相覆蓋。
    if (effect.id.startsWith('custom-')) {
        return `custom|${effect.id}|${effect.targetEnemyId ?? "all"}`;
    }

    // 暴擊率與暴擊傷害效果各自保留，後續由傷害公式以乘算方式合併。
    if (effect.category === 'criticalRate' && effect.action === 'increase') {
        return `criticalRate|${effect.id}`;
    }
    if (effect.category === 'criticalDamage' && effect.action === 'increase') {
        return `criticalDamage|${effect.id}`;
    }

    // 速度增減益依動作共用群組，環境速度與角色技能速度互相覆蓋／刷新。
    if (effect.category === 'speed' && attribute === '速度') {
        return `speed|${effect.action}`;
    }

    // 物攻與魔攻各自成組，外部攻擊提升可與角色技能互相覆蓋。
    if (effect.category === 'attack' && effect.action === 'increase') {
        if (attribute === '物攻') {
            return 'attack|increase|physicalAttack';
        }
        if (attribute === '魔攻') {
            return 'attack|increase|magicAttack';
        }

        // 屬性傷害提升為獨立群組，不與物攻、魔攻混在一起。
        if (/屬性傷害$/.test(attribute) || /^[火水風地雷光暗](?:屬性)?傷害$/.test(attribute) || /^[火水風地雷光暗]傷$/.test(attribute)) {
            return 'elementDamage|increase';
        }
    }

    // 外部降防與角色技能降防依物防、魔防分開比較。
    if (effect.category === 'defense' && effect.action === 'decrease') {
        if (attribute === '物防') {
            return `defense|decrease|physicalDefense|${effect.targetEnemyId ?? "all"}`;
        }
        if (attribute === '魔防') {
            return `defense|decrease|magicDefense|${effect.targetEnemyId ?? "all"}`;
        }

        // 同一屬性的抗性降低可互相覆蓋；不同屬性不互相覆蓋。
        const resistanceMatch = attribute.match(/^([火水風地雷光暗])(?:屬性)?(?:抗性|抗)$/);
        if (resistanceMatch) {
            return `elementResistance|decrease|${resistanceMatch[1]}|${effect.targetEnemyId ?? "all"}`;
        }
    }

    return [
        effect.targetSide,
        effect.range,
        effect.action,
        effect.category,
        attribute,
        effect.targetEnemyId ?? "all",
    ].join('|');
}

/**
 * 取得效果的比較數值。
 *
 * 優先使用 magnitude，沒有時才使用 value。
 */
function getMagnitudeValue(
    effect: EngineEffect,
): number | null {
    return (
        parsePercent(effect.magnitude) ??
        parsePercent(effect.value)
    );
}

/**
 * 比較新舊效果幅度。
 *
 * 同類效果覆蓋時：
 * - 幅度採較高者
 * - 持續時間仍然使用新效果的持續時間
 */
function getHigherMagnitude(
    previous: number | null,
    incoming: number | null,
): number | null {
    if (previous === null) return incoming;
    if (incoming === null) return previous;

    return Math.max(previous, incoming);
}

/**
 * 成功發動效果後，更新時間軸。
 */
/**
 * 已預先解析的確定性效果。相同一次施放中，效果定義對所有狀態都相同，
 * 因此 effectKey、幅度、持續時間及傷害效果判定不應在每個狀態重複計算。
 */
type PreparedCertainEffect = {
    effect: EngineEffect;
    effectKey: string;
    magnitudeValue: number | null;
    expiresAt: number;
    applicationId: string;
    isDamageEffect: boolean;
};

function prepareCertainEffect(
    effect: EngineEffect,
    castTime: number,
    effectIndex: number,
): PreparedCertainEffect | null {
    const durationResult = parseDuration(effect.duration);
    if (durationResult.invalid || durationResult.seconds === null) return null;

    return {
        effect,
        effectKey: getEffectTimelineGroupKey(effect),
        magnitudeValue: getMagnitudeValue(effect),
        expiresAt: castTime + durationResult.seconds,
        applicationId: `${effect.id}@${castTime}#${effectIndex}`,
        isDamageEffect: isDamageEffectV2(effect),
    };
}

/**
 * 將已解析的確定性效果直接套用到本次呼叫建立的私有狀態陣列。
 * 呼叫端會先複製陣列，因此這裡可安全地原地更新，避免每筆效果都複製
 * activeEffects 與可能很長的 damageEffectHistory。
 */
function applyPreparedCertainEffectInPlace(
    state: EffectTimelineState,
    prepared: PreparedCertainEffect,
    castTime: number,
): void {
    const { effect, effectKey, magnitudeValue, expiresAt } = prepared;
    const previousIndex = state.activeEffects.findIndex(
        item => item.effectKey === effectKey,
    );

    if (previousIndex >= 0) {
        const previous = state.activeEffects[previousIndex];
        const higherMagnitude = getHigherMagnitude(
            previous.magnitudeValue,
            magnitudeValue,
        );
        const useIncomingEffect =
            magnitudeValue !== null &&
            (
                previous.magnitudeValue === null ||
                magnitudeValue >= previous.magnitudeValue
            );

        state.activeEffects[previousIndex] = {
            effect: useIncomingEffect ? effect : previous.effect,
            effectKey,
            appliedAt: castTime,
            expiresAt,
            magnitudeValue: higherMagnitude,
        };
    } else {
        state.activeEffects.push({
            effect,
            effectKey,
            appliedAt: castTime,
            expiresAt,
            magnitudeValue,
        });
    }

    if (prepared.isDamageEffect) {
        (state.damageEffectHistory ??= []).push({
            applicationId: prepared.applicationId,
            effect,
            appliedAt: castTime,
            expiresAt,
            magnitudeValue,
        });
    }
}

/**
 * 產生狀態識別字串。
 *
 * 完全相同的效果狀態可以合併機率。
 */

function createStateKey(
    state: EffectTimelineState,
): string {
    return JSON.stringify(
        {
            activeEffects: state.activeEffects
                .map(item => ({
                    effectKey: item.effectKey,
                    appliedAt: item.appliedAt,
                    expiresAt: item.expiresAt,
                    magnitudeValue: item.magnitudeValue,
                    effect: item.effect,
                }))
                .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))),
            damageEffectHistory: getDamageEffectHistoryStateKeyV2(state.damageEffectHistory ?? []),
        },
    )
}


/**
 * 合併完全相同的機率狀態。
 */
export function mergeEffectTimelineStates(
    states: EffectTimelineState[],
): EffectTimelineState[] {
    const merged = new Map<string, EffectTimelineState>();

    for (const state of states) {
        if (state.probability <= 0) continue;

        const key = createStateKey(state);
        const existing = merged.get(key);

        if (existing) {
            existing.probability += state.probability;
        } else {
            merged.set(key, {
                // 兩個時間軸陣列均採不可變傳遞；套用函式會在原地修改前複製。
                activeEffects: state.activeEffects,
                // 歷史紀錄採不可變方式傳遞；後續若要追加傷害效果，
                // 會先在套用函式內複製，這裡不必為每個合併狀態複製整份歷史。
                damageEffectHistory: state.damageEffectHistory,
                probability: state.probability,
            });
        }
    }

    return Array.from(merged.values());
}

/**
 * 在技能施放當下判定效果。
 *
 * 每個效果的發動機率獨立判定。
 * 每次技能施放都會重新判定。
 *
 * 注意：
 * 這裡不會先移除「剛好在施放時間到期」的效果。
 * 舊效果會保留到當次傷害計算完成後。
 * 即時治療、清除、必殺值增加等效果不會被誤報持續時間錯誤。
 * 攻擊提升、暴擊率提升、敵方防禦降低等持續效果，仍會檢查持續時間。
 * 缺少持續時間的持續效果，仍會保留警告並暫不加入時間軸。
 */
/**
 * 套用一組已確認為 100% 且屬於持續效果的效果。
 *
 * 排程中的環境效果符合這個條件，而且每次只會更新單一確定狀態，
 * 不需要建立機率分支，也不需要透過 mergeEffectTimelineStates
 * 對同一個狀態反覆 JSON 序列化、合併。
 *
 * 此函式仍沿用 applySuccessfulEffect 的覆蓋、幅度及持續時間規則；
 * 若遇到非確定、清除或非時間軸效果則略過，避免擴大適用範圍。
 */
export function applyCertainTimelineEffectsAtCast(
    state: EffectTimelineState,
    effects: EngineEffect[],
    castTime: number,
): EffectTimelineState {
    const currentState: EffectTimelineState = {
        ...state,
        activeEffects: filterArrayPreservingIdentity(
            state.activeEffects,
            item => item.expiresAt === null || item.expiresAt >= castTime,
        ),
        // 沒有新增新版傷害效果時，沿用原歷史陣列身分，讓 WeakMap 狀態鍵快取可重用。
        damageEffectHistory: state.damageEffectHistory,
    };
    let damageHistoryCopied = false;
    let activeEffectsCopied = currentState.activeEffects !== state.activeEffects;

    for (const [effectIndex, effect] of effects.entries()) {
        const chance = parseEffectChance(effect.chance);
        if (chance !== 1 || isClearAllStatusDownEffect(effect) || isNonTimelineEffect(effect)) {
            continue;
        }

        const prepared = prepareCertainEffect(effect, castTime, effectIndex);
        if (!prepared) continue;
        if (!activeEffectsCopied) {
            currentState.activeEffects = [...currentState.activeEffects];
            activeEffectsCopied = true;
        }
        if (prepared.isDamageEffect && !damageHistoryCopied) {
            currentState.damageEffectHistory = [
                ...(currentState.damageEffectHistory ?? []),
            ];
            damageHistoryCopied = true;
        }
        applyPreparedCertainEffectInPlace(currentState, prepared, castTime);
    }

    return currentState;
}

export function applyEffectsAtCast(
    states: EffectTimelineState[],
    effects: EngineEffect[],
    castTime: number,
): EffectTimelineResult {
    // 先移除施放時間之前就已經到期的效果。
    // 到期時間剛好等於施放時間的效果仍然保留，
    // 讓它可以參與當次效果判定及傷害計算。
    const activeEffectsCopied = new WeakSet<EffectTimelineState>();
    let currentStates: EffectTimelineState[] = states.map(state => {
        const nextState: EffectTimelineState = {
            ...state,
            activeEffects: filterArrayPreservingIdentity(
                state.activeEffects,
                item => item.expiresAt === null || item.expiresAt >= castTime,
            ),
            // 先沿用不可變歷史；只有真的要追加傷害效果時才複製。
            damageEffectHistory: state.damageEffectHistory,
        };
        if (nextState.activeEffects !== state.activeEffects) {
            activeEffectsCopied.add(nextState);
        }
        return nextState;
    })

    const warnings: string[] = []
    // 這個計算模式會略過所有小於 100% 的機率效果，因此本函式內
    // 的效果套用都是確定性轉換，不會在每一筆效果後產生新分支。
    // 先記錄是否真的有修改時間軸，最後只合併一次，避免每筆效果都
    // 對完整 activeEffects／damageEffectHistory 做 JSON 狀態鍵序列化。
    let timelineWasChanged = false
    // 每個狀態的歷史只在第一次追加傷害效果前複製一次。
    const damageHistoryCopied = new WeakSet<EffectTimelineState>()

    // 雙攻／雙防保持原始單筆效果；新版解析器會在機率判定後拆分面向，
    // 避免同一個雙效果被拆成兩次獨立機率判定。
    for (const [effectIndex, effect] of effects.entries()) {
      const chance = parseEffectChance(effect.chance);

      // 強度計算與指定比較不模擬任何機率效果。
      // 依遊戲資料規則，有機率的效果只有有害狀態（例如自身束縛、封印），
      // 這些狀態不影響本工具計算的傷害，因此直接略過，不建立成功／失敗分支。
      // 未標示機率或明確 100% 的效果仍正常套用。
      if (chance === null) {
        warnings.push(
          `效果發動機率無法辨識：「${effect.chance}」，此效果暫不加入時間軸。`,
        );
        continue;
      }
      if (chance < 1) continue;

      // 廣域狀態清除是即時效果；本工具只處理確定會發動的清除效果。
      if (isClearAllStatusDownEffect(effect)) {
        // 只有確定發動的清除效果會進入強度計算時間軸。
        currentStates = currentStates.map(state => {
          const cleared = applySuccessfulStatusDownClear(state, effect);
          if (cleared.activeEffects !== state.activeEffects) {
            activeEffectsCopied.add(cleared);
          }
          return cleared;
        });
        timelineWasChanged = true;
        continue;
      }

      // 其他即時效果不進入持續效果時間軸。
      if (isNonTimelineEffect(effect)) {
        continue;
      }
      const prepared = prepareCertainEffect(effect, castTime, effectIndex);

      if (!prepared) {
        warnings.push(
          `效果持續時間未提供或無法辨識：「${effect.duration || "空白"}」，此效果暫不加入時間軸。`,
        );
        continue;
      }

      // 效果資料只解析一次，再逐一更新每個狀態；不再為每筆效果複製
      // 完整 activeEffects 與 damageEffectHistory 陣列。
      for (const state of currentStates) {
        if (!activeEffectsCopied.has(state)) {
          state.activeEffects = [...state.activeEffects];
          activeEffectsCopied.add(state);
        }
        if (prepared.isDamageEffect && !damageHistoryCopied.has(state)) {
          state.damageEffectHistory = [
            ...(state.damageEffectHistory ?? []),
          ];
          damageHistoryCopied.add(state);
        }
        applyPreparedCertainEffectInPlace(state, prepared, castTime);
      }
      timelineWasChanged = true;
    }

    // 效果套用期間不會建立機率分支；延後到全部效果處理完再合併，
    // 與逐筆合併的最終狀態及機率總和相同，但只需建立一次狀態鍵。
    if (timelineWasChanged && (currentStates.length > 1 || currentStates[0]?.probability <= 0)) {
      currentStates = mergeEffectTimelineStates(currentStates);
    }

    return {
        states: currentStates,
        warnings: Array.from(new Set(warnings)),
    };
}

/**
 * 取得指定時間點仍然有效的效果。
 *
 * 效果開始時間小於或等於指定時間才會生效。
 * 到期時間等於指定時間時，仍然視為有效。
 */
export function getActiveEffectsAtTime(
    state: EffectTimelineState,
    time: number,
): TimedEffect[] {
    return state.activeEffects.filter(
        (item) =>
            item.appliedAt <= time &&
            (
                item.expiresAt === null ||
                item.expiresAt >= time
            ),
    );
}
/**
 * 當次傷害計算完成後，移除已到期效果。
 *
 * 到期時間等於當前時間的效果，
 * 會在這一步才正式移除。
 */
export function expireEffectsAfterDamage(
    state: EffectTimelineState,
    actionTime: number,
): EffectTimelineState {
    return {
        ...state,
        activeEffects: filterArrayPreservingIdentity(
            state.activeEffects,
            item => item.expiresAt === null || item.expiresAt > actionTime,
        ),
        // 本函式只清理舊版 activeEffects，不會修改新版傷害歷史。
        // 保留陣列身分可重用歷史狀態鍵快取。
        damageEffectHistory: state.damageEffectHistory,
    };
}
