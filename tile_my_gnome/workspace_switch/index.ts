import * as Main from 'resource:///org/gnome/shell/ui/main.js';

/** The part of GNOME's workspace animation this reads; private, so absent from the typings. */
interface SwitchAnimation {
    _switchData: object | null;
}

/**
 * WorkspaceSwitch — tells whether GNOME is sliding from one workspace to another (keyboard, moving a window, or a
 * swipe). While it slides, GNOME draws copies of the windows; a window resized then has its copies laid out again
 * after Clutter's layout pass, and the slide is not redrawn until the resizing stops: it froze halfway and then jumped
 * to its end.
 */
export class WorkspaceSwitch {
    get inProgress(): boolean {
        const animation = (Main.wm as unknown as { _workspaceAnimation?: SwitchAnimation })._workspaceAnimation;
        return (animation?._switchData ?? null) !== null;
    }
}
