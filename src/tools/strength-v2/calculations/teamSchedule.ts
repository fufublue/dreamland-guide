import { ACTION_GAUGE_SPEED_CONSTANT } from "./ranking";

export type TeamSkillKey = "normalAttack" | "skill1" | "skill2" | "ultimate";

export interface TeamMemberScheduleInput {
  id: string;
  name: string;
  speed: number;
  /** 角色開場必殺槽，預設 0。 */
  initialUltimateGauge?: number;
  /** 普通攻擊／技能一／技能二各自增加的必殺槽。必殺技本身不預設增加。 */
  ultimateGaugeGain?: Partial<Record<TeamSkillKey, number>>;
  ultimateGaugeMultiplier?: number;
  /** 第三波開始前已經過的一技能冷卻秒數。 */
  initialSkill1CooldownElapsedSeconds?: number | null;
  /** 第三波開始前已經過的二技能冷卻秒數。 */
  initialSkill2CooldownElapsedSeconds?: number | null;
  skill1CooldownSeconds: number | null;
  skill2CooldownSeconds: number | null;
}

export interface TeamActionOption<TSharedState> {
  skillKey: TeamSkillKey;
  /** 此行動在目前共用效果狀態下的預估傷害。 */
  damage: number;
  healing?: number;
  /** 施放技能後的共用效果狀態。 */
  nextSharedState: TSharedState;
  /** 技能是否可施放；未提供時視為可施放。 */
  available?: boolean;
  warnings?: string[];
}

export interface TeamScheduledAction {
  characterId: string;
  characterName: string;
  slot: number;
  skillKey: TeamSkillKey;
  actionTime: number;
  damage: number;
  healing: number;
  ultimateGaugeBefore: number;
  ultimateGaugeAfter: number;
}

export interface TeamScheduleResult<TSharedState> {
  actions: TeamScheduledAction[];
  totalDamage: number;
  totalHealing: number;
  finalSharedState: TSharedState;
  warnings: string[];
}

export interface TeamScheduleInput<TSharedState> {
  members: TeamMemberScheduleInput[];
  remainingSeconds: number;
  initialSharedState: TSharedState;
  /** 依照角色、技能與當下共用狀態計算可選技能。 */
  getActionOptions: (
    member: TeamMemberScheduleInput,
    slot: number,
    actionTime: number,
    sharedState: TSharedState,
    ultimateGauge: number,
  ) => TeamActionOption<TSharedState>[];
  /** 同一時間有多名角色可行動時，決定先後順序。預設以當下傷害高者優先。 */
  compareReadyActions?: (
    left: TeamActionOption<TSharedState> & { slot: number },
    right: TeamActionOption<TSharedState> & { slot: number },
  ) => number;
}

interface MemberRuntime {
  actionPoints: 0 | 1 | 2;
  initialActionPending: boolean;
  nextGaugeTime: number | null;
  ultimateGauge: number;
  lastSkill1Cast: number | null;
  lastSkill2Cast: number | null;
}

const EPSILON = 1e-8;
const MAX_ULTIMATE_GAUGE = 10000;

/**
 * 三人共用戰鬥時間軸的第一階段排程器。
 *
 * 與舊版「每名角色各自跑完整排程再相加」不同，本函式在每個時間點
 * 只維護一份 sharedState；同時間可行動的角色會依序計算，後行動者
 * 會讀取前一名角色剛更新的效果狀態。
 *
 * 目前採用當下傷害優先的可替換選擇策略；之後可透過 compareReadyActions
 * 接上完整的多步搜尋／最高總分最佳化器。這個階段不宣稱已達全域最佳解。
 */
export function createTeamSchedule<TSharedState>(
  input: TeamScheduleInput<TSharedState>,
): TeamScheduleResult<TSharedState> {
  const warnings: string[] = [];
  const actions: TeamScheduledAction[] = [];
  let sharedState = input.initialSharedState;
  let totalDamage = 0;
  let totalHealing = 0;

  if (!Number.isFinite(input.remainingSeconds) || input.remainingSeconds < 0) {
    return {
      actions,
      totalDamage,
      totalHealing,
      finalSharedState: sharedState,
      warnings: ["模擬時間必須是大於或等於零的有效數字。"],
    };
  }

  const runtime: MemberRuntime[] = input.members.map((member) => {
    if (!Number.isFinite(member.speed) || member.speed <= 0) {
      warnings.push(`${member.name}的速度無效，無法安排行動。`);
    }
    const interval = member.speed > 0
      ? ACTION_GAUGE_SPEED_CONSTANT / member.speed
      : null;
    return {
      actionPoints: 1,
      initialActionPending: true,
      nextGaugeTime: interval,
      ultimateGauge: Math.max(0, Math.min(MAX_ULTIMATE_GAUGE, member.initialUltimateGauge ?? 0)),
      lastSkill1Cast: null,
      lastSkill2Cast: null,
    };
  });

  const compare = input.compareReadyActions ?? ((left, right) => right.damage - left.damage);
  let guard = 0;
  const maxIterations = Math.max(1000, input.members.length * 10000);

  while (guard++ < maxIterations) {
    let nextTime = Number.POSITIVE_INFINITY;
    runtime.forEach((state) => {
      if (state.initialActionPending) nextTime = 0;
      else if (state.actionPoints < 2 && state.nextGaugeTime !== null) {
        nextTime = Math.min(nextTime, state.nextGaugeTime);
      }
    });

    if (!Number.isFinite(nextTime) || nextTime > input.remainingSeconds + EPSILON) break;
    const actionTime = Math.max(0, nextTime);

    // 同一時間點所有完成行動條累積的角色都先取得行動點。
    runtime.forEach((state, slot) => {
      const member = input.members[slot];
      if (state.initialActionPending) {
        state.initialActionPending = false;
      } else if (state.actionPoints < 2 && state.nextGaugeTime !== null && state.nextGaugeTime <= actionTime + EPSILON) {
        state.actionPoints = (state.actionPoints + 1) as 1 | 2;
        const interval = member.speed > 0 ? ACTION_GAUGE_SPEED_CONSTANT / member.speed : null;
        state.nextGaugeTime = state.actionPoints < 2 && interval !== null
          ? actionTime + interval
          : null;
      }
    });

    // 逐一處理同一時間點的所有可行動角色；每次施放後重新評估，
    // 因此先行動者套用的效果能影響同時間後行動者的傷害。
    while (true) {
      const ready: Array<{ slot: number; option: TeamActionOption<TSharedState> }> = [];

      runtime.forEach((state, slot) => {
        if (state.actionPoints <= 0) return;
        const member = input.members[slot];
        const options = input.getActionOptions(
          member,
          slot,
          actionTime,
          sharedState,
          state.ultimateGauge,
        ).filter((option) => option.available !== false && Number.isFinite(option.damage));

        const cooldownFiltered = options.filter((option) => {
          if (option.skillKey === "skill1") {
            return member.skill1CooldownSeconds !== null &&
              (state.lastSkill1Cast === null || actionTime + EPSILON >= state.lastSkill1Cast + member.skill1CooldownSeconds);
          }
          if (option.skillKey === "skill2") {
            return member.skill2CooldownSeconds !== null &&
              (state.lastSkill2Cast === null || actionTime + EPSILON >= state.lastSkill2Cast + member.skill2CooldownSeconds);
          }
          if (option.skillKey === "ultimate") return state.ultimateGauge >= MAX_ULTIMATE_GAUGE - EPSILON;
          return true;
        });

        if (cooldownFiltered.length > 0) {
          // 每位角色先取自己的當下最佳選項，再比較同時間角色的行動順序。
          const best = [...cooldownFiltered].sort((a, b) => b.damage - a.damage)[0];
          ready.push({ slot, option: best });
        }
      });

      if (ready.length === 0) break;
      ready.sort((a, b) => compare(
        { ...a.option, slot: a.slot },
        { ...b.option, slot: b.slot },
      ));

      const selected = ready[0];
      const member = input.members[selected.slot];
      const state = runtime[selected.slot];
      const option = selected.option;
      const gaugeBefore = state.ultimateGauge;
      const gaugeGain = option.skillKey === "ultimate"
        ? 0
        : (member.ultimateGaugeGain?.[option.skillKey] ?? 0) * (member.ultimateGaugeMultiplier ?? 1);
      const gaugeAfter = option.skillKey === "ultimate"
        ? 0
        : Math.min(MAX_ULTIMATE_GAUGE, gaugeBefore + gaugeGain);

      actions.push({
        characterId: member.id,
        characterName: member.name,
        slot: selected.slot,
        skillKey: option.skillKey,
        actionTime,
        damage: Math.max(0, option.damage),
        healing: Math.max(0, option.healing ?? 0),
        ultimateGaugeBefore: gaugeBefore,
        ultimateGaugeAfter: gaugeAfter,
      });
      totalDamage += Math.max(0, option.damage);
      totalHealing += Math.max(0, option.healing ?? 0);
      sharedState = option.nextSharedState;
      state.ultimateGauge = gaugeAfter;
      state.actionPoints = (state.actionPoints - 1) as 0 | 1;
      if (option.skillKey === "skill1") state.lastSkill1Cast = actionTime;
      if (option.skillKey === "skill2") state.lastSkill2Cast = actionTime;
      warnings.push(...(option.warnings ?? []));

      // 若仍有一個儲存行動點，可在同一時間繼續行動；否則開始累積下一格。
      if (state.actionPoints === 0 && state.nextGaugeTime === null) {
        const interval = member.speed > 0 ? ACTION_GAUGE_SPEED_CONSTANT / member.speed : null;
        state.nextGaugeTime = interval === null ? null : actionTime + interval;
      }
    }
  }

  if (guard >= maxIterations) warnings.push("排程達到安全迭代上限，已提前停止。請檢查角色速度或技能設定。");

  return {
    actions,
    totalDamage,
    totalHealing,
    finalSharedState: sharedState,
    warnings: [...new Set(warnings)],
  };
}
