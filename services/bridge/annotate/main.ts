/**
 * The picker's entry, bundled to the script the preview relay serves at
 * `/__oncue/annotate.js`. The relay replaces the placeholder string with the
 * origin allowed to frame this preview, the same one it names in
 * `frame-ancestors`, so the picker talks to OnCue's page and nothing else.
 */

import { installPicker } from "./picker";

installPicker(window, "__ONCUE_PARENT_ORIGIN__");
