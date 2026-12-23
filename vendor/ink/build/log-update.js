import ansiEscapes from 'ansi-escapes';
import cliCursor from 'cli-cursor';
import { cursorPositionChanged, buildCursorSuffix, buildCursorOnlySequence, buildReturnToBottomPrefix, hideCursorEscape, } from './cursor-helpers.js';
// Count visible lines in a string, ignoring the trailing empty element
// that `split('\n')` produces when the string ends with '\n'.
const visibleLineCount = (lines, str) => str.endsWith('\n') ? lines.length - 1 : lines.length;
// Lazy cursor getters resolve against live Yoga layout. Each renderer prepares
// one numeric snapshot per flush and invalidates unconsumed snapshots on state
// resets so they cannot cross flush boundaries.
const snapshotCursorPosition = (position) => position ? { x: position.x, y: position.y } : undefined;
const createStandard = (stream, { showCursor = false } = {}) => {
    let previousLineCount = 0;
    let previousOutput = '';
    let hasHiddenCursor = false;
    let cursorPosition;
    let cursorDirty = false;
    let previousCursorPosition;
    let cursorWasShown = false;
    let previousHasTrailingNewline = true;
    let preparedActiveCursor;
    let activeCursorPrepared = false;
    const prepareActiveCursor = () => {
        if (!activeCursorPrepared) {
            preparedActiveCursor = snapshotCursorPosition(cursorDirty ? cursorPosition : undefined);
            activeCursorPrepared = true;
        }
        return preparedActiveCursor;
    };
    const consumeActiveCursor = () => {
        const activeCursor = prepareActiveCursor();
        preparedActiveCursor = undefined;
        activeCursorPrepared = false;
        return activeCursor;
    };
    const invalidateActiveCursor = () => {
        preparedActiveCursor = undefined;
        activeCursorPrepared = false;
    };
    const hasChanges = (str, activeCursor) => {
        const cursorChanged = cursorPositionChanged(activeCursor, previousCursorPosition);
        return str !== previousOutput || cursorChanged;
    };
    const render = (str) => {
        if (!showCursor && !hasHiddenCursor) {
            cliCursor.hide(stream);
            hasHiddenCursor = true;
        }
        // Only use cursor if setCursorPosition was called since last render.
        // This ensures stale positions don't persist after component unmount.
        const activeCursor = consumeActiveCursor();
        cursorDirty = false;
        const cursorChanged = cursorPositionChanged(activeCursor, previousCursorPosition);
        if (!hasChanges(str, activeCursor)) {
            return false;
        }
        const lines = str.split('\n');
        const visibleCount = visibleLineCount(lines, str);
        const hasTrailingNewline = str.endsWith('\n');
        const cursorSuffix = buildCursorSuffix(visibleCount, activeCursor, hasTrailingNewline);
        if (str === previousOutput && cursorChanged) {
            stream.write(buildCursorOnlySequence({
                cursorWasShown,
                previousLineCount,
                previousCursorPosition,
                visibleLineCount: visibleCount,
                cursorPosition: activeCursor,
                hasTrailingNewline: previousHasTrailingNewline,
            }));
        }
        else {
            previousOutput = str;
            const returnPrefix = buildReturnToBottomPrefix(cursorWasShown, previousLineCount, previousCursorPosition);
            stream.write(returnPrefix +
                ansiEscapes.eraseLines(previousLineCount) +
                str +
                cursorSuffix);
            previousLineCount = lines.length;
            previousHasTrailingNewline = hasTrailingNewline;
        }
        previousCursorPosition = activeCursor ? { ...activeCursor } : undefined;
        cursorWasShown = activeCursor !== undefined;
        return true;
    };
    render.clear = () => {
        const prefix = buildReturnToBottomPrefix(cursorWasShown, previousLineCount, previousCursorPosition);
        stream.write(prefix + ansiEscapes.eraseLines(previousLineCount));
        previousOutput = '';
        previousLineCount = 0;
        previousCursorPosition = undefined;
        cursorWasShown = false;
        previousHasTrailingNewline = true;
        invalidateActiveCursor();
    };
    render.done = () => {
        previousOutput = '';
        previousLineCount = 0;
        previousCursorPosition = undefined;
        cursorWasShown = false;
        previousHasTrailingNewline = true;
        invalidateActiveCursor();
        if (!showCursor) {
            cliCursor.show(stream);
            hasHiddenCursor = false;
        }
    };
    render.reset = () => {
        previousOutput = '';
        previousLineCount = 0;
        previousCursorPosition = undefined;
        cursorWasShown = false;
        previousHasTrailingNewline = true;
        invalidateActiveCursor();
    };
    render.sync = (str) => {
        const activeCursor = consumeActiveCursor();
        cursorDirty = false;
        const lines = str.split('\n');
        previousOutput = str;
        previousLineCount = lines.length;
        previousHasTrailingNewline = str.endsWith('\n');
        if (!activeCursor && cursorWasShown) {
            stream.write(hideCursorEscape);
        }
        if (activeCursor) {
            stream.write(buildCursorSuffix(visibleLineCount(lines, str), activeCursor, previousHasTrailingNewline));
        }
        previousCursorPosition = activeCursor ? { ...activeCursor } : undefined;
        cursorWasShown = activeCursor !== undefined;
    };
    render.setCursorPosition = (position) => {
        cursorPosition = position;
        cursorDirty = true;
        invalidateActiveCursor();
    };
    render.isCursorDirty = () => cursorDirty;
    render.willRender = (str) => hasChanges(str, prepareActiveCursor());
    return render;
};
const createIncremental = (stream, { showCursor = false } = {}) => {
    let previousLines = [];
    let previousOutput = '';
    let hasHiddenCursor = false;
    let cursorPosition;
    let cursorDirty = false;
    let previousCursorPosition;
    let cursorWasShown = false;
    let previousHasTrailingNewline = true;
    let preparedActiveCursor;
    let activeCursorPrepared = false;
    const prepareActiveCursor = () => {
        if (!activeCursorPrepared) {
            preparedActiveCursor = snapshotCursorPosition(cursorDirty ? cursorPosition : undefined);
            activeCursorPrepared = true;
        }
        return preparedActiveCursor;
    };
    const consumeActiveCursor = () => {
        const activeCursor = prepareActiveCursor();
        preparedActiveCursor = undefined;
        activeCursorPrepared = false;
        return activeCursor;
    };
    const invalidateActiveCursor = () => {
        preparedActiveCursor = undefined;
        activeCursorPrepared = false;
    };
    const hasChanges = (str, activeCursor) => {
        const cursorChanged = cursorPositionChanged(activeCursor, previousCursorPosition);
        return str !== previousOutput || cursorChanged;
    };
    const render = (str) => {
        if (!showCursor && !hasHiddenCursor) {
            cliCursor.hide(stream);
            hasHiddenCursor = true;
        }
        // Only use cursor if setCursorPosition was called since last render.
        // This ensures stale positions don't persist after component unmount.
        const activeCursor = consumeActiveCursor();
        cursorDirty = false;
        const cursorChanged = cursorPositionChanged(activeCursor, previousCursorPosition);
        if (!hasChanges(str, activeCursor)) {
            return false;
        }
        const nextLines = str.split('\n');
        const visibleCount = visibleLineCount(nextLines, str);
        const previousVisible = visibleLineCount(previousLines, previousOutput);
        if (str === previousOutput && cursorChanged) {
            stream.write(buildCursorOnlySequence({
                cursorWasShown,
                previousLineCount: previousLines.length,
                previousCursorPosition,
                visibleLineCount: visibleCount,
                cursorPosition: activeCursor,
                hasTrailingNewline: previousHasTrailingNewline,
            }));
            previousCursorPosition = activeCursor ? { ...activeCursor } : undefined;
            cursorWasShown = activeCursor !== undefined;
            return true;
        }
        const returnPrefix = buildReturnToBottomPrefix(cursorWasShown, previousLines.length, previousCursorPosition);
        if (str === '\n' || previousOutput.length === 0) {
            const cursorSuffix = buildCursorSuffix(visibleCount, activeCursor, str.endsWith('\n'));
            stream.write(returnPrefix +
                ansiEscapes.eraseLines(previousLines.length) +
                str +
                cursorSuffix);
            cursorWasShown = activeCursor !== undefined;
            previousCursorPosition = activeCursor ? { ...activeCursor } : undefined;
            previousOutput = str;
            previousLines = nextLines;
            previousHasTrailingNewline = str.endsWith('\n');
            return true;
        }
        const hasTrailingNewline = str.endsWith('\n');
        // We aggregate all chunks for incremental rendering into a buffer, and then write them to stdout at the end.
        const buffer = [];
        buffer.push(returnPrefix);
        // Clear extra lines if the current content's line count is lower than the previous.
        if (visibleCount < previousVisible) {
            const previousHadTrailingNewline = previousOutput.endsWith('\n');
            const extraSlot = previousHadTrailingNewline ? 1 : 0;
            buffer.push(ansiEscapes.eraseLines(previousVisible - visibleCount + extraSlot), ansiEscapes.cursorUp(visibleCount));
        }
        else {
            buffer.push(ansiEscapes.cursorUp(previousLines.length - 1));
        }
        for (let i = 0; i < visibleCount; i++) {
            const isLastLine = i === visibleCount - 1;
            // We do not write lines if the contents are the same. This prevents flickering during renders.
            if (nextLines[i] === previousLines[i]) {
                // Don't move past the last line when there's no trailing newline,
                // otherwise the cursor overshoots the rendered block.
                if (!isLastLine || hasTrailingNewline) {
                    buffer.push(ansiEscapes.cursorNextLine);
                }
                continue;
            }
            buffer.push(ansiEscapes.cursorTo(0) +
                nextLines[i] +
                ansiEscapes.eraseEndLine +
                // Don't append newline after the last line when the input
                // has no trailing newline (fullscreen mode).
                (isLastLine && !hasTrailingNewline ? '' : '\n'));
        }
        const cursorSuffix = buildCursorSuffix(visibleCount, activeCursor, hasTrailingNewline);
        buffer.push(cursorSuffix);
        stream.write(buffer.join(''));
        cursorWasShown = activeCursor !== undefined;
        previousCursorPosition = activeCursor ? { ...activeCursor } : undefined;
        previousOutput = str;
        previousLines = nextLines;
        previousHasTrailingNewline = hasTrailingNewline;
        return true;
    };
    render.clear = () => {
        const prefix = buildReturnToBottomPrefix(cursorWasShown, previousLines.length, previousCursorPosition);
        stream.write(prefix + ansiEscapes.eraseLines(previousLines.length));
        previousOutput = '';
        previousLines = [];
        previousCursorPosition = undefined;
        cursorWasShown = false;
        previousHasTrailingNewline = true;
        invalidateActiveCursor();
    };
    render.done = () => {
        previousOutput = '';
        previousLines = [];
        previousCursorPosition = undefined;
        cursorWasShown = false;
        previousHasTrailingNewline = true;
        invalidateActiveCursor();
        if (!showCursor) {
            cliCursor.show(stream);
            hasHiddenCursor = false;
        }
    };
    render.reset = () => {
        previousOutput = '';
        previousLines = [];
        previousCursorPosition = undefined;
        cursorWasShown = false;
        previousHasTrailingNewline = true;
        invalidateActiveCursor();
    };
    render.sync = (str) => {
        const activeCursor = consumeActiveCursor();
        cursorDirty = false;
        const lines = str.split('\n');
        previousOutput = str;
        previousLines = lines;
        previousHasTrailingNewline = str.endsWith('\n');
        if (!activeCursor && cursorWasShown) {
            stream.write(hideCursorEscape);
        }
        if (activeCursor) {
            stream.write(buildCursorSuffix(visibleLineCount(lines, str), activeCursor, previousHasTrailingNewline));
        }
        previousCursorPosition = activeCursor ? { ...activeCursor } : undefined;
        cursorWasShown = activeCursor !== undefined;
    };
    render.setCursorPosition = (position) => {
        cursorPosition = position;
        cursorDirty = true;
        invalidateActiveCursor();
    };
    render.isCursorDirty = () => cursorDirty;
    render.willRender = (str) => hasChanges(str, prepareActiveCursor());
    return render;
};
const create = (stream, { showCursor = false, incremental = false } = {}) => {
    if (incremental) {
        return createIncremental(stream, { showCursor });
    }
    return createStandard(stream, { showCursor });
};
const logUpdate = { create };
export default logUpdate;
//# sourceMappingURL=log-update.js.map