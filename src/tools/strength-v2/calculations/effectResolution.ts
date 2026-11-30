/**
 * 第二代效果解析層（暫不接入既有傷害計算）。
 *
 * 目的：
 * - 保留 effectTimeline 的原始 TimedEffect，不在這裡修改或覆蓋它們。
 * - 在指定實際受作用對象後，才解析全體／單體範圍。
 * - 將雙攻、雙防拆成物理／魔法面向。
 * - 依「實際對象 + 面向 + 屬性 + 增減方向」分組。
 * - 同組幅度取最大值、到期時間取最晚值，讓較弱的新效果也能刷新期限。
 *
 * 目前刻意不從 effectTimeline.ts 或傷害計算模組呼叫，
 * 以便先獨立驗證新規則，不改變線上功能的結果。
 */

import type { EngineEffect, EffectAction } from "../../../engine/types/effect";
import type { TimedEffect } from "./effectTimeline";

export type DamageEffectAspect =
  | "physicalAttack"
  | "magicAttack"
  | "physicalDefense"
  | "magicDefense"
  | "elementDamage"
  | "elementResistance"
  | "criticalRate"
  | "criticalDamage";

export type DamageElement =
  | "fire"
  | "water"
  | "wind"
  | "earth"
  | "thunder"
  | "light"
  | "dark";

export type DamageEffectRecipient =
  | { side: "ally"; id?: string }
  | { side: "enemy"; id: string };

export interface ResolvedDamageEffect {
  /** 實際受作用對象的識別值；不使用原始 all/single 標籤分組。 */
  recipientKey: string;
  aspect: DamageEffectAspect;
  element: DamageElement | null;
  action: Extract<EffectAction, "increase" | "decrease">;
  /** 百分比數值，例如 40 代表 40%。 */
  magnitude: number;
  appliedAt: number;
  /** null 代表沒有期限；正常時間軸效果通常會有期限。 */
  expiresAt: number | null;
  /** 保留來源紀錄，方便除錯與日後顯示。 */
  sourceEffects: TimedEffect[];
}

const ELEMENT_NAMES: Record<string, DamageElement> = {
  火: "fire",
  火屬性: "fire",
  水: "water",
  水屬性: "water",
  風: "wind",
  風屬性: "wind",
  地: "earth",
  地屬性: "earth",
  雷: "thunder",
  雷屬性: "thunder",
  光: "light",
  光屬性: "light",
  暗: "dark",
  暗屬性: "dark",
};

function parseMagnitude(
  effect: EngineEffect,
  fallback: number | null,
): number | null {
  const raw = effect.magnitude || effect.value;
  const match = raw?.match(/-?\d+(?:\.\d+)?/);
  if (!match) return fallback;
  const parsed = Number(match[0]);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function parseElementAttribute(attribute: string): DamageElement | null {
  const normalized = attribute.trim();
  for (const [prefix, element] of Object.entries(ELEMENT_NAMES)) {
    if (
      normalized === `${prefix}傷` ||
      normalized === `${prefix}傷害` ||
      normalized === `${prefix}屬性傷害` ||
      normalized === `${prefix}抗` ||
      normalized === `${prefix}抗性` ||
      normalized === `${prefix}屬性抗性`
    ) {
      return element;
    }
  }
  const match = normalized.match(
    /^([火水風地雷光暗])(?:屬性)?(?:傷|傷害|抗|抗性)$/,
  );
  return match ? (ELEMENT_NAMES[match[1]] ?? null) : null;
}

function expandEffect(effect: EngineEffect): Array<{
  aspect: DamageEffectAspect;
  element: DamageElement | null;
}> {
  const attribute = (effect.attribute || "").trim();

  if (effect.category === "attack" || effect.category === "defense") {
    if (attribute === "雙攻") {
      return [
        { aspect: "physicalAttack", element: null },
        { aspect: "magicAttack", element: null },
      ];
    }
    if (attribute === "雙防") {
      return [
        { aspect: "physicalDefense", element: null },
        { aspect: "magicDefense", element: null },
      ];
    }
    if (attribute === "物攻")
      return [{ aspect: "physicalAttack", element: null }];
    if (attribute === "魔攻") return [{ aspect: "magicAttack", element: null }];
    if (attribute === "物防")
      return [{ aspect: "physicalDefense", element: null }];
    if (attribute === "魔防")
      return [{ aspect: "magicDefense", element: null }];

    const element = parseElementAttribute(attribute);
    if (element && /傷/.test(attribute)) {
      return [{ aspect: "elementDamage", element }];
    }
    if (element && /抗/.test(attribute)) {
      return [{ aspect: "elementResistance", element }];
    }
  }

  if (effect.category === "elementDamage") {
    const element = parseElementAttribute(attribute);
    return element ? [{ aspect: "elementDamage", element }] : [];
  }
  if (effect.category === "criticalRate") {
    return [{ aspect: "criticalRate", element: null }];
  }
  if (effect.category === "criticalDamage") {
    return [{ aspect: "criticalDamage", element: null }];
  }

  return [];
}

function appliesToRecipient(
  effect: EngineEffect,
  recipient: DamageEffectRecipient,
): boolean {
  if (recipient.side === "ally") {
    // 目前已確認的我方增益只會是自身或我方全體。
    return effect.targetSide === "self" || effect.targetSide === "ally";
  }

  if (effect.targetSide !== "enemy") return false;
  // 未指定 targetEnemyId 視為敵方全體；有指定則只作用於該敵人。
  return !effect.targetEnemyId || effect.targetEnemyId === recipient.id;
}

function laterExpiry(a: number | null, b: number | null): number | null {
  // null 在這個資料模型中代表沒有到期時間，因此視為最晚。
  if (a === null || b === null) return null;
  return Math.max(a, b);
}

/**
 * 將目前時間軸中的效果解析成「指定實際對象」的傷害相關效果。
 * 呼叫端應先用 getActiveEffectsAtTime 篩選指定時間點仍有效的效果。
 */
export function resolveDamageEffectsForRecipient(
  timedEffects: TimedEffect[],
  recipient: DamageEffectRecipient,
  recipientElement?: DamageElement,
): ResolvedDamageEffect[] {
  const recipientKey =
    recipient.side === "enemy"
      ? `enemy:${recipient.id}`
      : `ally:${recipient.id ?? "current"}`;

  const grouped = new Map<string, ResolvedDamageEffect>();

  for (const timed of timedEffects) {
    const effect = timed.effect;
    if (effect.action !== "increase" && effect.action !== "decrease") continue;
    if (!appliesToRecipient(effect, recipient)) continue;

    for (const expanded of expandEffect(effect)) {
      // 屬性傷害／抗性只影響對應元素；指定角色元素時排除其他元素。
      if (
        (expanded.aspect === "elementDamage" ||
          expanded.aspect === "elementResistance") &&
        recipientElement &&
        expanded.element !== recipientElement
      )
        continue;

      const magnitude = parseMagnitude(effect, timed.magnitudeValue);
      if (magnitude === null) continue;

      const groupKey = [
        recipientKey,
        expanded.aspect,
        expanded.element ?? "none",
        effect.action,
      ].join("|");

      const existing = grouped.get(groupKey);
      if (!existing) {
        grouped.set(groupKey, {
          recipientKey,
          aspect: expanded.aspect,
          element: expanded.element,
          action: effect.action,
          magnitude,
          appliedAt: timed.appliedAt,
          expiresAt: timed.expiresAt,
          sourceEffects: [timed],
        });
        continue;
      }

      existing.magnitude = Math.max(existing.magnitude, magnitude);
      existing.appliedAt = Math.max(existing.appliedAt, timed.appliedAt);
      existing.expiresAt = laterExpiry(existing.expiresAt, timed.expiresAt);
      existing.sourceEffects.push(timed);
    }
  }

  return Array.from(grouped.values());
}
