/**
 * Charts feature wiring: listeners, view init, legacy window exports.
 * Loaded via guarded dynamic import from app.js; absent in editions without charts.
 */
import {
  initChartsView,
  initChartsListeners,
  renderChartSourceTabsUI,
  renderChartSourceList,
} from "../modules/charts.js";

export { initChartsView, renderChartSourceList };

export function init() {
  initChartsListeners();
  window.addEventListener("sf:charts_sources_changed", () => {
    renderChartSourceTabsUI();
  });
  // Legacy globals used by charts-ui.js entry and inline handlers
  window.initChartsView = initChartsView;
  window.renderChartSourceList = renderChartSourceList;
}
