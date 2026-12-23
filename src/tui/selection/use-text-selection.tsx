/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 *
 * Ported from qwen-code `packages/cli/src/ui/selection/use-text-selection.tsx`
 * (Apache-2.0). Adaptations for noharness (2026-12-17):
 *  - Coordinates: upstream infers the frame anchor from terminal/frame heights
 *    (alt-screen top/bottom pinning); we use the DSR-measured frame-top row
 *    (1-based terminal row of the frame's first line), which is exact under our
 *    bottom-anchored VP layout.
 *  - Mouse events: upstream subscribes via its KeypressContext readline pipeline;
 *    we receive pre-parsed SGR events from the App raw interceptor layer
 *    (`subscribeMouse`) — the single choke point that keeps mouse bytes away
 *    from useInput.
 *  - Clipboard: upstream's commandUtils → our PowerShell EncodedCommand bridge.
 *  - Debug logger: dropped (console only).
 * Behavior preserved: press→drag→release char selection, double=word,
 * triple=line spans, bare-click clearing, scroll/stream/resize invalidation
 * (visible-region-only scope, B1).
 */

import { useCallback, useEffect, useRef, type MutableRefObject } from 'react';
import { useStdout, type ReadonlyFrame } from 'ink';
import { copyToClipboard } from '../clipboard.js';
import { getScreenBuffer, type ScreenBuffer } from './screen-buffer.js';
import {
  SelectionState,
  type NormalizedSelection,
  type SelectionMode,
} from './selection-state.js';
import { getSelectedText } from './selection-text.js';
import { spanAtForMode } from './selection-span.js';
import {
  snapWideChar,
  pointInViewport,
  clampToViewport,
  type ViewportRect,
} from './selection-coords.js';

interface ScrollState {
  scrollTop: number;
  scrollHeight: number;
  innerHeight: number;
}

const sameViewportContent = (
  previous: ReadonlyFrame | null,
  current: ReadonlyFrame,
  rect: ViewportRect,
): boolean => {
  if (!previous) {
    return false;
  }
  for (let y = rect.y; y < rect.y + rect.height; y++) {
    for (let x = rect.x; x < rect.x + rect.width; x++) {
      const cell = previous.cells[y]?.[x];
      const currentCell = current.cells[y]?.[x];
      if (
        cell?.value !== currentCell?.value ||
        cell?.fullWidth !== currentCell?.fullWidth
      ) {
        return false;
      }
    }
  }
  return true;
};

const sameViewportRect = (
  previous: ViewportRect | null,
  current: ViewportRect | null,
): current is ViewportRect =>
  previous !== null &&
  current !== null &&
  previous.x === current.x &&
  previous.y === current.y &&
  previous.width === current.width &&
  previous.height === current.height;

/** Read-only view of the live selection, for consumers that must not own it. */
export interface SelectionQuery {
  getRange: () => NormalizedSelection | null;
  getBounds: () => ViewportRect | null;
  /** 复制当前选区（走 hook 内部 copySelection 全路径）。true = 有选区且已复制。 */
  copy: () => boolean;
}

/** 预解析后的鼠标事件（App raw 层产出，形态见 parseMouseEvent）。 */
export interface RoutedMouseEvent {
  name: 'left-press' | 'move' | 'left-release';
  col: number; // 1 基终端列
  row: number; // 1 基终端行
}

export type MouseHandler = (event: RoutedMouseEvent) => void;

export interface TextSelectionControllerProps {
  /** Selection is only handled while active. */
  isActive: boolean;
  /** DSR 实测：帧首行所在的终端 1 基行号；null = 锚点未就绪。 */
  getFrameTopRow: () => number | null;
  /** 帧坐标的可选区（内容裁剪区）。 */
  getViewportRect: () => ViewportRect | null;
  getScrollState: () => ScrollState;
  hitTestScrollbar: (location: { col: number; row: number }) => boolean;
  /** App raw 层的统一鼠标事件分发（1002h 升级由 App 依据 isActive 自行管理）。 */
  subscribeMouse: (handler: MouseHandler) => () => void;
  /**
   * 递增信号：每次变化强制清空当前选区（Esc 逃生舱在"位移阈值"模式下必需——
   * 那种模式 isActive 恒真，没有 isActive 翻转可供触发清除）。
   */
  clearSignal?: number;
  /** Optional sink exposing the live selection range to other components. */
  selectionQueryRef?: MutableRefObject<SelectionQuery | null>;
  /** Input buffers can preserve logical newlines across visually wrapped rows. */
  getSelectionText?: (selection: NormalizedSelection) => string;
}

/** Max gap between clicks (ms) to count as a double/triple click. */
export const MULTI_CLICK_MS = 400;
const selectionOwners = new WeakMap<NodeJS.WriteStream, SelectionState>();

interface ClickRecord {
  x: number;
  y: number;
  time: number;
  count: number;
}

/**
 * Headless controller that turns mouse press/drag/release in selectable
 * regions into a text selection: it maps terminal coordinates to the
 * composited frame, drives the {@link SelectionState}, highlights the range
 * through the frame controller, and copies on release.
 */
export function TextSelectionController(
  props: TextSelectionControllerProps,
): null {
  const { stdout } = useStdout();
  const selectionRef = useRef(new SelectionState());
  const dragScrollTopRef = useRef<number | null>(null);
  const baselineScrollTopRef = useRef<number>(0);
  const baselineScrollHeightRef = useRef<number>(0);
  const baselineFrameRef = useRef<ReadonlyFrame | null>(null);
  const baselineRectRef = useRef<ViewportRect | null>(null);
  const activeRectIndexRef = useRef<number | null>(null);
  const selectionGenerationRef = useRef(0);
  // Generation of a queued frame-invalidation that has not run yet; a release
  // in the same generation must not copy content the repaint already replaced.
  const pendingInvalidationGenRef = useRef<number | null>(null);
  const lastClickRef = useRef<ClickRecord | null>(null);
  // Anchor span and mode of an active word/line drag; null for char drags.
  const anchorSpanRef = useRef<{
    span: NormalizedSelection;
    mode: Exclude<SelectionMode, 'char'>;
  } | null>(null);
  const bufferRef = useRef<ScreenBuffer | undefined>(undefined);
  const propsRef = useRef(props);
  propsRef.current = props;

  const getBuffer = useCallback((): ScreenBuffer | undefined => {
    if (!bufferRef.current) {
      bufferRef.current = getScreenBuffer(stdout);
    }
    return bufferRef.current;
  }, [stdout]);

  const clearSelection = useCallback(() => {
    selectionGenerationRef.current += 1;
    activeRectIndexRef.current = null;
    const selection = selectionRef.current;
    anchorSpanRef.current = null;
    if (selection.isEmpty) {
      return;
    }
    selection.clear();
    if (selectionOwners.get(stdout) === selection) {
      selectionOwners.delete(stdout);
      getBuffer()?.setSelection(null);
    }
  }, [getBuffer, stdout]);

  const getSelectableRects = useCallback((): readonly ViewportRect[] => {
    const viewportRect = propsRef.current.getViewportRect();
    if (!viewportRect) {
      return [];
    }
    return [viewportRect];
  }, []);

  const getActiveRect = useCallback((): ViewportRect | null => {
    const index = activeRectIndexRef.current;
    return index === null ? null : (getSelectableRects()[index] ?? null);
  }, [getSelectableRects]);

  const applyHighlight = useCallback(() => {
    const selection = selectionRef.current;
    const normalized = selection.normalized();
    selectionOwners.set(stdout, selection);
    getBuffer()?.setSelection(
      normalized && !selection.isBareClick
        ? { ...normalized, bounds: getActiveRect() ?? undefined }
        : null,
    );
  }, [getBuffer, getActiveRect, stdout]);

  const recordBaseline = useCallback(
    (rect: ViewportRect) => {
      const scrollState = propsRef.current.getScrollState();
      baselineScrollTopRef.current = scrollState.scrollTop;
      baselineScrollHeightRef.current = scrollState.scrollHeight;
      baselineFrameRef.current = getBuffer()?.frame ?? null;
      baselineRectRef.current = rect;
    },
    [getBuffer],
  );

  const copySelection = useCallback(() => {
    if (selectionOwners.get(stdout) !== selectionRef.current) return;
    const normalized = selectionRef.current.normalized();
    const text = normalized
      ? (propsRef.current.getSelectionText?.(normalized) ??
        getSelectedText(
          getBuffer()?.frame ?? null,
          normalized,
          getActiveRect() ?? undefined,
        ))
      : '';
    if (text) {
      void copyToClipboard(text).catch((error: unknown) => {
        console.warn('[selection] 复制失败:', error);
      });
    }
  }, [getBuffer, getActiveRect, stdout]);

  // 上游用 terminalToGrid(col,row,termH,frameH) 推算锚点；我们用 DSR 实测帧顶
  // （getFrameTopRow）直接换算：y = row(1基) - frameTop(1基) = 0 基帧内行。
  // 锚点未就绪时返回 null → 事件整体丢弃（与上游的 mapEvent 返回 null 同义）。
  const mapEvent = useCallback(
    (event: RoutedMouseEvent): ReturnType<typeof snapWideChar> | null => {
      const buffer = getBuffer();
      if (!buffer) {
        return null;
      }
      const frameTopRow = propsRef.current.getFrameTopRow();
      if (frameTopRow === null) {
        return null;
      }
      const point = { x: event.col - 1, y: event.row - frameTopRow };
      return snapWideChar(buffer.frame, point);
    },
    [getBuffer],
  );

  // Extend an active word/line drag so the range spans from the original
  // multi-click span to the word/line boundary at the current point.
  const extendSpanDrag = useCallback(
    (point: { x: number; y: number }) => {
      const anchor = anchorSpanRef.current;
      if (!anchor) return;
      const { span, mode } = anchor;
      const selection = selectionRef.current;
      const frame = getBuffer()?.frame ?? null;
      const current = spanAtForMode(frame, mode, point) ?? {
        sx: point.x,
        sy: point.y,
        ex: point.x,
        ey: point.y,
      };
      const cursorAfter =
        point.y > span.ey || (point.y === span.ey && point.x >= span.ex);
      selection.anchor = cursorAfter
        ? { x: span.sx, y: span.sy }
        : { x: span.ex, y: span.ey };
      selection.focus = cursorAfter
        ? { x: current.ex, y: current.ey }
        : { x: current.sx, y: current.sy };
    },
    [getBuffer],
  );

  const extendActiveDrag = useCallback(
    (point: { x: number; y: number }) => {
      if (anchorSpanRef.current) {
        extendSpanDrag(point);
      } else {
        selectionRef.current.extend(point);
      }
    },
    [extendSpanDrag],
  );

  const handleMouse = useCallback(
    (event: RoutedMouseEvent) => {
      const selection = selectionRef.current;

      if (event.name === 'left-press') {
        selectionGenerationRef.current += 1;
        if (
          propsRef.current.hitTestScrollbar({ col: event.col, row: event.row })
        ) {
          clearSelection();
          return;
        }
        const point = mapEvent(event);
        const rects = getSelectableRects();
        const rectIndex = point
          ? rects.findIndex((rect) => pointInViewport(point, rect))
          : -1;
        if (!point || rectIndex < 0) {
          clearSelection();
          return;
        }
        const rect = rects[rectIndex];
        activeRectIndexRef.current = rectIndex;

        // Multi-click detection (double = word, triple = line).
        const now = Date.now();
        const prev = lastClickRef.current;
        const near =
          prev != null &&
          prev.y === point.y &&
          Math.abs(prev.x - point.x) <= 1 &&
          now - prev.time < MULTI_CLICK_MS;
        const count = near ? Math.min(prev!.count + 1, 3) : 1;
        lastClickRef.current = { x: point.x, y: point.y, time: now, count };

        if (count >= 2) {
          const frame = getBuffer()?.frame ?? null;
          const mode = count === 2 ? 'word' : 'line';
          const span = spanAtForMode(frame, mode, point);
          if (span) {
            // Enter a drag-capable word/line selection so a held double/triple
            // click can extend by word/line on move. Copy at press too: a
            // streaming repaint before release clears the selection, skipping
            // the release copy. Release copies again when the drag grew it.
            selection.start({ x: span.sx, y: span.sy }, mode);
            selection.extend({ x: span.ex, y: span.ey });
            anchorSpanRef.current = { span, mode };
            dragScrollTopRef.current =
              propsRef.current.getScrollState().scrollTop;
            recordBaseline(rect);
            applyHighlight();
            copySelection();
            return;
          }
        }

        anchorSpanRef.current = null;
        selection.start(point);
        dragScrollTopRef.current = propsRef.current.getScrollState().scrollTop;
        recordBaseline(rect);
        applyHighlight();
        return;
      }

      if (event.name === 'move') {
        if (selectionOwners.get(stdout) !== selection) {
          clearSelection();
          return;
        }
        if (!selection.dragging) {
          return;
        }
        // A held multi-click keeps its click record so pointer drift cannot
        // break a triple-click; char drags still break the chain.
        if (!anchorSpanRef.current) {
          lastClickRef.current = null;
        }
        // A scroll under a drag invalidates its viewport coordinates.
        if (
          activeRectIndexRef.current === 0 &&
          propsRef.current.getScrollState().scrollTop !==
            dragScrollTopRef.current
        ) {
          clearSelection();
          return;
        }
        const point = mapEvent(event);
        const rect = getActiveRect();
        if (!point || !rect) {
          clearSelection();
          return;
        }
        extendActiveDrag(clampToViewport(point, rect));
        applyHighlight();
        return;
      }

      if (event.name === 'left-release') {
        if (selectionOwners.get(stdout) !== selection) {
          clearSelection();
          return;
        }
        if (!selection.dragging) {
          return;
        }
        // A repaint invalidated this selection but the deferred clear has not
        // run yet; drop it without extending or copying the stale content.
        if (
          pendingInvalidationGenRef.current === selectionGenerationRef.current
        ) {
          clearSelection();
          return;
        }
        const point = mapEvent(event);
        const rect = getActiveRect();
        if (point && rect) {
          extendActiveDrag(clampToViewport(point, rect));
        }
        anchorSpanRef.current = null;
        selection.finish();
        if (selection.isEmpty || selection.isBareClick) {
          clearSelection();
          return;
        }
        applyHighlight();
        copySelection();
        return;
      }
    },
    [
      clearSelection,
      applyHighlight,
      copySelection,
      recordBaseline,
      mapEvent,
      getBuffer,
      getSelectableRects,
      getActiveRect,
      extendActiveDrag,
      stdout,
    ],
  );

  // 订阅 App raw 层的鼠标分发。isActive=false 时不订阅（事件不进状态机，
  // 但也不会被 App 的 press 分支当点击路由——模式门禁由 App 层裁定，见 step 4）。
  useEffect(() => {
    if (!props.isActive) return;
    return propsRef.current.subscribeMouse(handleMouse);
  }, [props.isActive, handleMouse]);

  // Invalidate the selection when the content scrolls, streams, or the
  // terminal resizes — anything that moves the composited frame under a fixed
  // selection. Our own highlight renders keep the frame's characters and
  // dimensions unchanged, so this does not feed back into a render loop.
  useEffect(() => {
    const buffer = getBuffer();
    if (!buffer) {
      return;
    }
    return buffer.subscribe((frame) => {
      if (selectionRef.current.isEmpty) {
        return;
      }
      if (selectionOwners.get(stdout) !== selectionRef.current) {
        clearSelection();
        return;
      }
      const { scrollTop, scrollHeight } = propsRef.current.getScrollState();
      const activeRect = getActiveRect();
      const isViewportSelection = activeRectIndexRef.current === 0;
      if (
        (isViewportSelection &&
          (scrollTop !== baselineScrollTopRef.current ||
            scrollHeight !== baselineScrollHeightRef.current)) ||
        !sameViewportRect(baselineRectRef.current, activeRect) ||
        !sameViewportContent(baselineFrameRef.current, frame, activeRect)
      ) {
        const invalidatedGeneration = selectionGenerationRef.current;
        pendingInvalidationGenRef.current = invalidatedGeneration;
        queueMicrotask(() => {
          pendingInvalidationGenRef.current = null;
          if (selectionGenerationRef.current === invalidatedGeneration) {
            clearSelection();
          }
        });
      }
    });
  }, [getBuffer, getActiveRect, clearSelection, stdout]);

  useEffect(() => {
    if (!props.isActive) {
      clearSelection();
    }
  }, [props.isActive, clearSelection]);

  // A sibling controller may already own the renderer selection.
  useEffect(() => clearSelection, [clearSelection]);

  // Esc 逃生舱通道：App 递增 clearSignal 强制清选区（不触碰 isActive）。
  useEffect(() => {
    if (props.clearSignal !== undefined && props.clearSignal > 0) {
      clearSelection();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.clearSignal]);

  // Expose the live selection to an external query ref.
  const selectionQueryRef = props.selectionQueryRef;
  useEffect(() => {
    if (!selectionQueryRef) {
      return;
    }
    selectionQueryRef.current = {
      getBounds: () =>
        selectionOwners.get(stdout) === selectionRef.current
          ? getActiveRect()
          : null,
      getRange: () => {
        const selection = selectionRef.current;
        if (
          selectionOwners.get(stdout) !== selection ||
          selection.isEmpty ||
          (selection.isCollapsed && selection.mode === 'char')
        ) {
          return null;
        }
        return selection.normalized();
      },
      copy: () => {
        if (selectionOwners.get(stdout) !== selectionRef.current) return false;
        const selection = selectionRef.current;
        if (selection.isEmpty || selection.isBareClick) return false;
        copySelection();
        return true;
      },
    };
    return () => {
      selectionQueryRef.current = null;
    };
  }, [selectionQueryRef, getActiveRect, copySelection, stdout]);

  return null;
}
