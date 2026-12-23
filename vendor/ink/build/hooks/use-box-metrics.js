import { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import { addLayoutListener } from '../dom.js';
import useStdout from './use-stdout.js';
const emptyMetrics = {
    width: 0,
    height: 0,
    left: 0,
    top: 0,
};
// React throws error #185 once 50 nested updates stack up on a root, so the loop
// guard below has to stop a self-sustaining cascade before that. The budget is
// shared by every useBoxMetrics instance on the root and charged once per commit
// in which any instance scheduled an update. A microtask refills it only after
// the current synchronous nested-update chain has unwound, so parent-routed
// commits cannot re-arm it while later input and timer events remain live.
const maxSelfDrivenMeasurements = 16;
const measurementGuards = new WeakMap();
const getMeasurementGuard = (rootNode) => {
    const existing = measurementGuards.get(rootNode);
    if (existing) {
        return existing;
    }
    const guard = {
        count: 0,
        listeners: new Set(),
    };
    measurementGuards.set(rootNode, guard);
    addLayoutListener(rootNode, () => {
        if (guard.count >= maxSelfDrivenMeasurements) {
            return;
        }
        let changed = false;
        for (const listener of guard.listeners) {
            changed = listener() || changed;
        }
        if (changed) {
            if (guard.count === 0) {
                queueMicrotask(() => {
                    guard.count = 0;
                });
            }
            guard.count += 1;
        }
    });
    return guard;
};
const addMeasurementListener = (rootNode, listener) => {
    const guard = getMeasurementGuard(rootNode);
    guard.listeners.add(listener);
    return () => {
        guard.listeners.delete(listener);
    };
};
// eslint-disable-next-line @typescript-eslint/no-restricted-types
const findRootNode = (node) => {
    if (!node) {
        return undefined;
    }
    if (!node.parentNode) {
        return node.nodeName === 'ink-root' ? node : undefined;
    }
    return findRootNode(node.parentNode);
};
/**
A React hook that returns the current layout metrics for a tracked box element.
It updates when layout changes (for example terminal resize, sibling/content changes, or position changes).

The hook returns `{width: 0, height: 0, left: 0, top: 0}` until the first layout pass completes. It also returns zeros when the tracked ref is detached.

Use `hasMeasured` to detect when the currently tracked element has been measured.

@example
```tsx
import {useRef} from 'react';
import {Box, Text, useBoxMetrics} from 'ink';

const Example = () => {
    const ref = useRef(null);
    const {width, height, left, top, hasMeasured} = useBoxMetrics(ref);
    return (
        <Box ref={ref}>
            <Text>
                {hasMeasured ? `${width}x${height} at ${left},${top}` : 'Measuring...'}
            </Text>
        </Box>
    );
};
```
*/
const useBoxMetrics = (
/* eslint-disable-next-line @typescript-eslint/no-restricted-types --
    Creating a ref object with an initial null, especially when the ref object
    will be passed to a DOM node's ref attribute, is common in React. */
ref) => {
    const [metrics, setMetrics] = useState(emptyMetrics);
    const [hasMeasured, setHasMeasured] = useState(false);
    // Per-instance measurement state. The budget itself lives on the ink root,
    // because React applies its nested-update limit at that scope too.
    const stateRef = useRef({
        last: null,
        hasMeasured: false,
        rootNode: undefined,
    });
    const { stdout } = useStdout();
    const updateMetrics = useCallback(() => {
        const state = stateRef.current;
        const rootNode = findRootNode(ref.current) ?? state.rootNode;
        if (rootNode) {
            state.rootNode = rootNode;
        }
        const guard = rootNode ? getMeasurementGuard(rootNode) : undefined;
        if (guard?.count >= maxSelfDrivenMeasurements) {
            return false;
        }
        const layout = ref.current?.yogaNode?.getComputedLayout() ?? emptyMetrics;
        const last = state.last;
        const hasChanged = last === null ||
            last.width !== layout.width ||
            last.height !== layout.height ||
            last.left !== layout.left ||
            last.top !== layout.top;
        if (hasChanged) {
            state.last = layout;
            setMetrics(layout);
        }
        const nextHasMeasured = Boolean(ref.current);
        const hasMeasuredChanged = nextHasMeasured !== state.hasMeasured;
        if (hasMeasuredChanged) {
            state.hasMeasured = nextHasMeasured;
        }
        setHasMeasured(nextHasMeasured);
        return hasChanged || hasMeasuredChanged;
    }, [ref]);
    // Runs after every render of this component.
    // This keeps metrics fresh when local state/props in this subtree change.
    useEffect(() => {
        updateMetrics();
    });
    // Subscribe to root layout commits so memoized components still receive
    // sibling-driven position/size updates, even when they skip re-rendering.
    useEffect(() => {
        const rootNode = findRootNode(ref.current);
        if (!rootNode) {
            return;
        }
        stateRef.current.rootNode = rootNode;
        return addMeasurementListener(rootNode, updateMetrics);
    });
    // Terminal resize events do not go through React's render cycle. Ink
    // recalculates Yoga layout in its own resize handler — registered in the
    // Ink constructor, before this hook mounts — so by the time the resize
    // callback runs, Yoga has already computed the post-resize metrics.
    useEffect(() => {
        const onResize = () => {
            // A resize is a new interaction, so it refills the budget even when
            // an earlier oscillation already tripped it.
            const rootNode = findRootNode(ref.current) ?? stateRef.current.rootNode;
            if (rootNode) {
                const guard = getMeasurementGuard(rootNode);
                guard.count = 0;
            }
            updateMetrics();
        };
        stdout.on('resize', onResize);
        return () => {
            stdout.off('resize', onResize);
        };
    }, [stdout, updateMetrics]);
    return useMemo(() => ({
        ...metrics,
        hasMeasured,
    }), [metrics, hasMeasured]);
};
export default useBoxMetrics;
//# sourceMappingURL=use-box-metrics.js.map