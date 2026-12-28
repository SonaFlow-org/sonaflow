// Translates the page as soon as the dictionary is parsed, without waiting for
// the app's module graph. app.js translates again when it boots; the pass is
// idempotent, and this one is what the user actually sees.
import { translatePage } from "./modules/i18n.js";

translatePage();
