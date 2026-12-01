import type { EngineEffect } from '../../../engine/types/effect';
import type { RawTimedEffectV2 } from './effectTimelineV2';

export type DamageElement = 'fire' | 'water' | 'wind' | 'earth' | 'thunder' | 'light' | 'dark';
export type EffectAspect =
    | 'physicalAttack' | 'magicAttack'
    | 'physicalDefense' | 'magicDefense'
    | 'elementDamage' | 'elementResistance'
    | 'criticalRate' | 'criticalDamage';

export interface ResolvedEffectV2 {
    /** 原始效果識別，供除錯追蹤；不參與覆蓋分組。 */
    originalEffectId: string;
    /** 實際承受效果的角色或敵人。 */
    recipientKey: string;
    aspect: EffectAspect;
    element: DamageElement | null;
    action: 'increase' | 'decrease';
    value: number;
    appliedAt: number;
    expiresAt: number;
    /** 合併後仍保留參與此效果鏈的來源 ID。 */
    sourceEffectIds: string[];
}

export interface ResolveEffectOptionsV2 {
    time: number;
    /** 目前正在計算傷害的角色 ID。 */
    characterId: string;
    /** 目前要計算傷害的角色屬性。 */
    characterElement: DamageElement;
    /** 目前戰場上的敵人 ID。 */
    enemyIds: string[];
}

export interface ResolveEffectResultV2 {
    effects: ResolvedEffectV2[];
    warnings: string[];
}

const ELEMENTS: Record<string, DamageElement> = {
    '火': 'fire', '水': 'water', '風': 'wind', '地': 'earth',
    '雷': 'thunder', '光': 'light', '暗': 'dark',
};

function getElement(attribute: string): DamageElement | null {
    const match = attribute.match(/^(火|水|風|地|雷|光|暗)/);
    return match ? ELEMENTS[match[1]] : null;
}

function getAspects(effect: EngineEffect): Array<{ aspect: EffectAspect; element: DamageElement | null }> {
    const attribute = effect.attribute.trim();
    if (attribute === '雙攻') return [
        { aspect: 'physicalAttack', element: null },
        { aspect: 'magicAttack', element: null },
    ];
    if (attribute === '雙防') return [
        { aspect: 'physicalDefense', element: null },
        { aspect: 'magicDefense', element: null },
    ];
    if (attribute === '物攻') return [{ aspect: 'physicalAttack', element: null }];
    if (attribute === '魔攻') return [{ aspect: 'magicAttack', element: null }];
    if (attribute === '物防') return [{ aspect: 'physicalDefense', element: null }];
    if (attribute === '魔防') return [{ aspect: 'magicDefense', element: null }];
    if (effect.category === 'criticalRate' || /^(暴擊率|爆擊率)$/.test(attribute)) {
        return [{ aspect: 'criticalRate', element: null }];
    }
    if (effect.category === 'criticalDamage' || /^(暴擊傷害|爆擊傷害|爆傷)$/.test(attribute)) {
        return [{ aspect: 'criticalDamage', element: null }];
    }
    if (/^(火|水|風|地|雷|光|暗)(屬性傷害|傷)$/.test(attribute)) {
        return [{ aspect: 'elementDamage', element: getElement(attribute) }];
    }
    if (/^(火|水|風|地|雷|光|暗)(屬性抗性|抗)$/.test(attribute)) {
        return [{ aspect: 'elementResistance', element: getElement(attribute) }];
    }
    // 通用屬性傷害環境效果依目前角色屬性解讀；通用屬性抗性語意尚未確認，刻意不猜。
    if (attribute === '屬性傷害') return [{ aspect: 'elementDamage', element: null }];
    return [];
}

/** 判斷是否為新版傷害計算涵蓋的持續效果。 */
export function isDamageEffectV2(effect: EngineEffect): boolean {
    return getAspects(effect).length > 0 &&
        (effect.action === 'increase' || effect.action === 'decrease');
}

/** 將角色資料中的中文屬性名稱轉成新版計算使用的元素代碼。 */
export function toDamageElementV2(value: string): DamageElement | null {
    const normalized = value.trim();
    const match = normalized.match(/^(火|水|風|地|雷|光|暗)/);
    return match ? ELEMENTS[match[1]] : null;
}

function getRecipients(effect: EngineEffect, options: ResolveEffectOptionsV2): string[] {
    if (effect.targetSide === 'self' || effect.targetSide === 'ally') {
        // 目前資料中的隊友增益為自身／全體隊友，不存在已確認的指定隊友單體效果。
        return [`ally:${options.characterId}`];
    }
    if (effect.targetSide !== 'enemy') return [];
    if (effect.targetEnemyId) {
        return options.enemyIds.includes(effect.targetEnemyId) ? [`enemy:${effect.targetEnemyId}`] : [];
    }
    if (effect.range === 'all') return options.enemyIds.map(id => `enemy:${id}`);
    if (effect.range === 'single') {
        // 強度計算與指定比較目前沒有逐次選擇敵人的操作；單體攻擊固定以敵人清單第一位為優先目標。
        // 因此角色資料中的「降單體／敵方單體」效果未附 targetEnemyId 時，應套用到同一個優先目標，
        // 而不是直接丟棄。若未提供敵人，回傳空陣列並由解析器留下警告。
        const priorityEnemyId = options.enemyIds[0];
        return priorityEnemyId ? [`enemy:${priorityEnemyId}`] : [];
    }
    return [];
}

function parseMagnitude(item: RawTimedEffectV2): number | null {
    if (item.magnitudeValue !== null && Number.isFinite(item.magnitudeValue)) return item.magnitudeValue;
    const text = item.effect.magnitude || item.effect.value || '';
    const match = text.match(/-?\d+(?:\.\d+)?/);
    if (!match) return null;
    const value = Number(match[0]);
    return Number.isFinite(value) ? value : null;
}

function groupKey(effect: Pick<ResolvedEffectV2, 'recipientKey' | 'aspect' | 'element' | 'action'>): string {
    return `${effect.recipientKey}|${effect.aspect}|${effect.element ?? 'none'}|${effect.action}`;
}

/**
 * 將時間軸保存的原始效果，依「實際承受者＋效果面向＋屬性＋方向」解析。
 * 同一效果鏈中保留最高幅度，並以最近一次施放的到期時間刷新整條效果鏈。
 * 較弱效果也會刷新期限；增益與減益因 action 不同而各自存在。
 */
// 同一份不可變效果歷史，常會在相同時間點、相同角色／敵人組合下，
// 因不同技能或不同敵人的傷害計算而重複解析。以歷史陣列身分及解析條件快取，
// 避免重複掃描紀錄、展開目標、分組及排序。WeakMap 不會延長歷史陣列生命週期。
const resolvedEffectCache = new WeakMap<
    RawTimedEffectV2[],
    Map<string, ResolveEffectResultV2>
>();

export function resolveEffectsForDamageV2(
    records: RawTimedEffectV2[],
    options: ResolveEffectOptionsV2,
): ResolveEffectResultV2 {
    const cacheKey = JSON.stringify([
        options.time,
        options.characterId,
        options.characterElement,
        options.enemyIds,
    ]);
    let historyCache = resolvedEffectCache.get(records);
    if (!historyCache) {
        historyCache = new Map<string, ResolveEffectResultV2>();
        resolvedEffectCache.set(records, historyCache);
    }
    const cached = historyCache.get(cacheKey);
    if (cached) return cached;

    const warnings = new Set<string>();
    const candidates: ResolvedEffectV2[] = [];

    for (const record of records) {
        // 不可先排除已過期的原始紀錄：較弱的新效果可能已在舊效果到期前刷新整條效果鏈，
        // 因此舊的高幅度仍須保留到刷新後的新期限。先按施放順序合併，最後才判斷是否仍有效。
        if (record.appliedAt > options.time) continue;
        const effect = record.effect;
        if (effect.action !== 'increase' && effect.action !== 'decrease') continue;
        const value = parseMagnitude(record);
        if (value === null) {
            warnings.add(`效果數值無法辨識：「${effect.originalText}」`);
            continue;
        }

        const aspects = getAspects(effect);
        if (aspects.length === 0) {
            if (effect.attribute === '屬性抗性') warnings.add('通用「屬性抗性」效果尚未確認是否代表所有屬性，暫不納入傷害計算。');
            continue;
        }
        const recipients = getRecipients(effect, options);
        if (recipients.length === 0) {
            if (effect.targetSide === 'enemy' && effect.range === 'single' && !effect.targetEnemyId && options.enemyIds.length === 0) {
                warnings.add(`單體敵方效果沒有可套用的優先目標：「${effect.originalText}」`);
            }
            continue;
        }

        for (const recipientKey of recipients) {
            for (const item of aspects) {
                const element = item.aspect === 'elementDamage' && item.element === null
                    ? options.characterElement
                    : item.element;
                if ((item.aspect === 'elementDamage' || item.aspect === 'elementResistance') && element !== options.characterElement) continue;
                candidates.push({
                    originalEffectId: effect.id,
                    recipientKey,
                    aspect: item.aspect,
                    element,
                    action: effect.action,
                    value,
                    appliedAt: record.appliedAt,
                    expiresAt: record.expiresAt,
                    sourceEffectIds: [effect.id],
                });
            }
        }
    }

    const groups = new Map<string, ResolvedEffectV2[]>();
    for (const candidate of candidates) {
        const key = groupKey(candidate);
        const group = groups.get(key) ?? [];
        group.push(candidate);
        groups.set(key, group);
    }

    const resolved: ResolvedEffectV2[] = [];
    for (const group of groups.values()) {
        // 同一施放時間的紀錄維持原始加入順序，確保同一次施放內後面的效果仍是最後刷新者。
        group.sort((a, b) => a.appliedAt - b.appliedAt);
        let current: ResolvedEffectV2 | null = null;
        for (const next of group) {
            if (!current || next.appliedAt > current.expiresAt) {
                if (current && current.expiresAt >= options.time) resolved.push(current);
                current = { ...next, sourceEffectIds: [...next.sourceEffectIds] };
                continue;
            }
            current.value = Math.max(current.value, next.value);
            current.expiresAt = next.expiresAt;
            current.appliedAt = next.appliedAt;
            current.originalEffectId = next.originalEffectId;
            current.sourceEffectIds = Array.from(new Set([...current.sourceEffectIds, ...next.sourceEffectIds]));
        }
        if (current && current.expiresAt >= options.time) resolved.push(current);
    }

    const result = { effects: resolved, warnings: [...warnings] };
    // 每份歷史最多保留 64 個時間／目標組合，避免長時間計算時快取無限制增長。
    if (historyCache.size >= 64) {
        const oldestKey = historyCache.keys().next().value;
        if (oldestKey !== undefined) historyCache.delete(oldestKey);
    }
    historyCache.set(cacheKey, result);
    return result;
}

/**
 * 將傷害效果歷史壓縮成目前仍有效的「每個實際承受者／效果面向」效果鏈。
 *
 * 必須在已知角色與敵人清單後才能安全壓縮：例如全體敵方效果與指定敵人
 * 單體效果，對 A 敵人可能屬於同一條刷新鏈，但對 B 敵人不是同一條鏈。
 * 因此先使用正式解析器展開目標，再將每條有效鏈轉成指定目標的紀錄。
 * 後續新增全體效果時，解析器仍會將它展開到各敵人，與這些指定目標紀錄
 * 正確銜接。
 *
 * 若同時存在 self 與 ally 原始效果，或解析器產生警告，則保留完整歷史。
 * 這是為了不破壞狀態清除對 self／ally 的差異處理，也不遺失原始警告。
 */
const compactedDamageHistoryCache = new WeakMap<
    RawTimedEffectV2[],
    Map<string, RawTimedEffectV2[]>
>();

const ELEMENT_LABELS: Record<DamageElement, string> = {
    fire: '火',
    water: '水',
    wind: '風',
    earth: '地',
    thunder: '雷',
    light: '光',
    dark: '暗',
};

function getCanonicalAspect(aspect: EffectAspect, element: DamageElement | null): {
    category: EngineEffect['category'];
    attribute: string;
} | null {
    switch (aspect) {
        case 'physicalAttack': return { category: 'attack', attribute: '物攻' };
        case 'magicAttack': return { category: 'attack', attribute: '魔攻' };
        case 'physicalDefense': return { category: 'defense', attribute: '物防' };
        case 'magicDefense': return { category: 'defense', attribute: '魔防' };
        case 'elementDamage':
            return element ? { category: 'attack', attribute: `${ELEMENT_LABELS[element]}傷` } : null;
        case 'elementResistance':
            return element ? { category: 'defense', attribute: `${ELEMENT_LABELS[element]}抗` } : null;
        case 'criticalRate': return { category: 'criticalRate', attribute: '暴擊率' };
        case 'criticalDamage': return { category: 'criticalDamage', attribute: '暴擊傷害' };
        default: return null;
    }
}

export interface DamageHistoryCompactionDiagnostics {
    fastPathHits: number;
    cacheHits: number;
    cacheMisses: number;
    cacheKeyBuildMs: number;
    resolveCalls: number;
}

export function compactDamageEffectHistoryForDamageV2(
    records: RawTimedEffectV2[],
    options: Omit<ResolveEffectOptionsV2, 'time'> & { time: number },
    diagnostics?: DamageHistoryCompactionDiagnostics,
): RawTimedEffectV2[] {
    if (records.length === 0 || !Number.isFinite(options.time)) {
        if (diagnostics) diagnostics.fastPathHits += 1;
        return records;
    }
    if (records.length === 1 && records[0].appliedAt <= options.time && records[0].expiresAt >= options.time) {
        if (diagnostics) diagnostics.fastPathHits += 1;
        return records;
    }

    // 單次掃描完成快速路徑判斷，不建立暫存 filter 陣列，也不先建立 JSON 快取鍵。
    let hasSelf = false;
    let hasAlly = false;
    let hasCurrentRecords = false;
    let hasFutureRecords = false;
    let allCurrentRecordsAreCompacted = true;
    for (const record of records) {
        if (record.effect.targetSide === 'self') hasSelf = true;
        if (record.effect.targetSide === 'ally') hasAlly = true;
        if (record.appliedAt > options.time) {
            hasFutureRecords = true;
        } else {
            hasCurrentRecords = true;
            if (!record.effect.id.startsWith('compacted-') || record.expiresAt < options.time) {
                allCurrentRecordsAreCompacted = false;
            }
        }
    }
    if (hasSelf && hasAlly) {
        if (diagnostics) diagnostics.fastPathHits += 1;
        return records;
    }

    // 已經是本函式產生的目標專屬紀錄，且目前仍有效時，不必建立快取鍵或重複解析。
    // 全部都是未來紀錄時也不需現在整理；等效果到達後再處理。
    if (!hasCurrentRecords || allCurrentRecordsAreCompacted) {
        if (diagnostics) diagnostics.fastPathHits += 1;
        return records;
    }

    const cacheKeyStartedAt = diagnostics ? performance.now() : 0;
    const cacheKey = JSON.stringify([
        options.time,
        options.characterId,
        options.characterElement,
        options.enemyIds,
    ]);
    if (diagnostics) diagnostics.cacheKeyBuildMs += performance.now() - cacheKeyStartedAt;

    let historyCache = compactedDamageHistoryCache.get(records);
    if (!historyCache) {
        historyCache = new Map<string, RawTimedEffectV2[]>();
        compactedDamageHistoryCache.set(records, historyCache);
    }
    const cached = historyCache.get(cacheKey);
    if (cached) {
        if (diagnostics) diagnostics.cacheHits += 1;
        return cached;
    }
    if (diagnostics) diagnostics.cacheMisses += 1;

    const futureRecords = records.filter(record => record.appliedAt > options.time);
    const currentRecords = hasFutureRecords
        ? records.filter(record => record.appliedAt <= options.time)
        : records;

    if (diagnostics) diagnostics.resolveCalls += 1;
    const resolved = resolveEffectsForDamageV2(currentRecords, options);
    if (resolved.warnings.length > 0) {
        historyCache.set(cacheKey, records);
        return records;
    }

    const compacted: RawTimedEffectV2[] = [];
    for (const item of resolved.effects) {
        const canonical = getCanonicalAspect(item.aspect, item.element);
        if (!canonical) {
            historyCache.set(cacheKey, records);
            return records;
        }

        const isAlly = item.recipientKey.startsWith('ally:');
        const targetEnemyId = isAlly
            ? null
            : item.recipientKey.slice('enemy:'.length);
        const targetSide: EngineEffect['targetSide'] = isAlly
            ? (hasSelf ? 'self' : 'ally')
            : 'enemy';
        const valueText = `${item.value}%`;
        const durationSeconds = Math.max(0, item.expiresAt - item.appliedAt);
        const id = `compacted-${item.recipientKey}-${item.aspect}-${item.action}-${item.appliedAt}-${item.expiresAt}`;
        const effect: EngineEffect = {
            id,
            action: item.action,
            targetSide,
            range: isAlly ? 'all' : 'single',
            targetEnemyId,
            category: canonical.category,
            attribute: canonical.attribute,
            searchableCategories: [canonical.category],
            magnitude: valueText,
            value: valueText,
            duration: `${durationSeconds}秒`,
            chance: '',
            originalText: `已整理效果：${canonical.attribute}${item.action === 'increase' ? '提升' : '降低'}${valueText}`,
            source: 'skill',
            calculations: [],
            reviewRequired: false,
            reviewIssues: [],
        };
        compacted.push({
            applicationId: id,
            effect,
            appliedAt: item.appliedAt,
            expiresAt: item.expiresAt,
            magnitudeValue: item.value,
        });
    }

    // 未來紀錄不應出現在一般排程狀態，但若有則不可提前丟棄。
    compacted.push(...futureRecords);
    compacted.sort((a, b) => a.appliedAt - b.appliedAt || a.applicationId.localeCompare(b.applicationId));

    // 如果輸出與原始歷史等長且逐筆等同，保留原陣列身分。
    const unchanged = compacted.length === records.length && compacted.every((record, index) => record === records[index]);
    const result = unchanged ? records : compacted;
    if (historyCache.size >= 64) {
        const oldestKey = historyCache.keys().next().value;
        if (oldestKey !== undefined) historyCache.delete(oldestKey);
    }
    historyCache.set(cacheKey, result);
    return result;
}
