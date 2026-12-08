import { stageSize } from "./stage-size.mjs";
import type { OverlayCard } from "./types";

/**
 * 每种画幅各自记住一份卡片布局。
 *
 * 卡片的 offsetX / offsetY / scale / captionY 都按当前画布的逻辑坐标保存,
 * 画布尺寸的唯一来源是 overlay/stage-size.mjs(h 1920×1080、v 1080×1920、
 * 4:3 1440×1080)。切换画幅时:
 *
 * 1. 先把当前画幅的实时布局快照写进 `params.layoutByRatio[from]`
 *    (拖动、滚轮、参数面板的改动都已经落在 card.params 里,
 *    编辑过程中还会通过 commitLayoutByRatio 实时同步这份记录);
 * 2. 目标画幅已有记录 → 直接取出,用户在该画幅的微调优先,不做换算;
 * 3. 目标画幅没有记录 → 按新旧画布的宽/高比例换算当前布局,而不是原样照搬:
 *    offsetX 跟宽度比,offsetY 与 captionY(同为纵向坐标)跟高度比;
 *    scale 是卡片自身的均匀缩放(无量纲,且有 0.4~3 的独立量程),
 *    不随画幅做非等比拉伸,原样携带 —— 换算结果会固化成目标画幅的记录。
 *
 * 整个模块是纯函数式的:不修改入参卡片。编辑台在函数式 setOverlay
 * 更新器里以「最新 state 的 doc.ratio」作为 from 调用本函数;连续快速
 * 切换时 React 把多个更新器按入队顺序链式应用,每次的 from 都是上一次
 * 切换后的画幅,中间画幅的布局只会写进它自己的记录,不会污染目标画幅。
 */

export const RATIO_IDS = ["h", "v", "4:3"] as const;
export type RatioId = (typeof RATIO_IDS)[number];

export const LAYOUT_KEYS = ["offsetX", "offsetY", "scale", "captionY"] as const;
export type LayoutKey = (typeof LAYOUT_KEYS)[number];
/** 一份画幅布局:只包含四个布局键中的有限数值,缺省的键不写 */
export type RatioLayout = Partial<Record<LayoutKey, number>>;
/** `params.layoutByRatio` 的结构:按画幅 id 存一份布局快照 */
export type LayoutByRatio = Record<string, RatioLayout>;

/** 横向坐标键:随画布宽度比换算 */
const X_KEYS = new Set<LayoutKey>(["offsetX"]);
/** 纵向坐标键:随画布高度比换算(captionY 是字幕的纵向位置) */
const Y_KEYS = new Set<LayoutKey>(["offsetY", "captionY"]);

/** 画幅 id 归一化:认不出的值一律按横版 h(与 stage-size.mjs 的兜底一致) */
export function normalizeRatio(ratio: string | null | undefined): RatioId {
  return ratio === "v" || ratio === "4:3" ? ratio : "h";
}

function asFiniteNumber(value: unknown): number | null {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "string" && value.trim() !== "") {
    const n = Number(value);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

/** 读出并清洗 layoutByRatio:非法结构/非有限数值一律剔除,避免污染换算 */
function readLayoutByRatio(value: unknown): LayoutByRatio {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const out: LayoutByRatio = {};
  for (const [ratio, layout] of Object.entries(value as Record<string, unknown>)) {
    if (!layout || typeof layout !== "object" || Array.isArray(layout)) continue;
    const clean: RatioLayout = {};
    for (const key of LAYOUT_KEYS) {
      const n = asFiniteNumber((layout as Record<string, unknown>)[key]);
      if (n !== null) clean[key] = n;
    }
    if (Object.keys(clean).length > 0) out[ratio] = clean;
  }
  return out;
}

/** 从卡片 params 抽取当前实时布局(只收四个布局键上的有限数值) */
export function snapshotLayout(params: Record<string, unknown> | undefined): RatioLayout {
  const out: RatioLayout = {};
  if (!params) return out;
  for (const key of LAYOUT_KEYS) {
    const n = asFiniteNumber(params[key]);
    if (n !== null) out[key] = n;
  }
  return out;
}

/**
 * 把一份布局从 `from` 画布的逻辑坐标换算到 `to` 画布。
 * 坐标取整为整数像素(编辑台的 offset 滑块步进 10、拖拽也按整数写入);
 * scale 保持原值,由用户在每个画幅里独立用滚轮/滑块调整。
 */
export function scaleLayoutForRatio(
  layout: RatioLayout,
  from: string,
  to: string,
): RatioLayout {
  const fromSize = stageSize(normalizeRatio(from));
  const toSize = stageSize(normalizeRatio(to));
  const kx = toSize.w / fromSize.w;
  const ky = toSize.h / fromSize.h;
  const out: RatioLayout = {};
  for (const key of LAYOUT_KEYS) {
    const n = layout[key];
    if (n === undefined) continue;
    if (key === "scale") {
      out.scale = n;
    } else if (X_KEYS.has(key)) {
      out[key] = Math.round(n * kx);
    } else if (Y_KEYS.has(key)) {
      out[key] = Math.round(n * ky);
    }
  }
  return out;
}

function hasLayout(layout: RatioLayout | undefined): layout is RatioLayout {
  return !!layout && Object.keys(layout).length > 0;
}

/**
 * 切换画幅的核心:保存 `from` 的当前布局,取出(或按比例换算)`to` 的布局。
 * 返回新的卡片数组;`from === to`(归一化后)时原样返回入参数组引用。
 */
export function switchRatioLayout(
  cards: OverlayCard[],
  from: string,
  to: string,
): OverlayCard[] {
  const fromRatio = normalizeRatio(from);
  const toRatio = normalizeRatio(to);
  if (fromRatio === toRatio) return cards;

  return cards.map((card) => {
    const saved = readLayoutByRatio(card.params?.layoutByRatio);
    // 当前画面上的实时布局:拖动/滚轮/面板改完的最新值都在这里
    const current = snapshotLayout(card.params);

    // 1) 当前画幅的布局落进它自己的记录(以实时值为准)
    const byRatio: LayoutByRatio = { ...saved, [fromRatio]: current };

    // 2) 目标画幅:有记录优先;没有就按画布比例换算,并固化为目标记录
    let next: RatioLayout;
    if (hasLayout(saved[toRatio])) {
      next = { ...saved[toRatio] };
    } else {
      next = scaleLayoutForRatio(current, fromRatio, toRatio);
      byRatio[toRatio] = next;
    }

    // next 只覆盖布局键,卡片的其余参数(kind 相关内容、主题等)原样保留
    return {
      ...card,
      params: { ...card.params, ...next, layoutByRatio: byRatio },
    };
  });
}

/**
 * 编辑过程中的实时落盘:拖动卡片、滚轮缩放、参数面板改值之后,
 * 把合并补丁后的四个布局键同步进「当前画幅」的 layoutByRatio 记录。
 *
 * 这样微调在发生的当下就属于当前画幅(而不是只活在 card.params 里、
 * 等下次切换才被快照);切走再切回时 switchRatioLayout 直接取回这份记录,
 * 横版微调能原样恢复。返回新的 params 对象,不修改入参。
 */
export function commitLayoutByRatio(
  params: Record<string, unknown>,
  ratio: string,
): Record<string, unknown> {
  const nextParams: Record<string, unknown> = { ...params };
  const byRatio = readLayoutByRatio(nextParams.layoutByRatio);
  byRatio[normalizeRatio(ratio)] = snapshotLayout(nextParams);
  return { ...nextParams, layoutByRatio: byRatio };
}
