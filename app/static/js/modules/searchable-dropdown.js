import { L, translatePage } from "./i18n.js";
import { placeDropdown } from "./ui-utils.js";

export function createSearchableDropdown({ container, options, initialValue, onChange }) {
  if (!container) return;

  let isOpen = false;
  let currentValue = initialValue || options[0]?.code;
  
  // Render initial markup
  container.innerHTML = `
    <div class="charts-country-trigger">
      <span class="charts-country-current-text"></span>
      <svg class="charts-country-trigger-icon" viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2">
        <polyline points="6 9 12 15 18 9"></polyline>
      </svg>
    </div>
    <div class="charts-country-panel" hidden>
      <div class="charts-country-search-wrap">
        <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round">
          <circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/>
        </svg>
        <input type="text" class="charts-country-search-inner" placeholder="${L("charts.country_search_placeholder")}" autocomplete="off">
      </div>
      <ul class="charts-country-option-list"></ul>
    </div>
  `;

  const trigger = container.querySelector('.charts-country-trigger');
  const panel = container.querySelector('.charts-country-panel');
  const searchInput = container.querySelector('.charts-country-search-inner');
  const list = container.querySelector('.charts-country-option-list');
  const currentText = container.querySelector('.charts-country-current-text');

  function updateTriggerText() {
    const selected = options.find(o => o.code === currentValue);
    currentText.textContent = selected ? selected.label : currentValue;
  }

  function renderOptions(filter = '') {
    const query = filter.toLowerCase().trim();
    list.innerHTML = '';
    
    const filtered = options.filter(o => 
      o.label.toLowerCase().includes(query) || o.code.toLowerCase() === query
    );

    if (filtered.length === 0) {
      list.innerHTML = `<li class="charts-country-option-empty">${L("search.no_results")}</li>`;
      return;
    }

    filtered.forEach(opt => {
      const li = document.createElement('li');
      li.className = `charts-country-option ${opt.code === currentValue ? 'is-selected' : ''}`;
      li.dataset.code = opt.code;
      li.textContent = opt.label;
      li.addEventListener('click', (e) => {
        e.stopPropagation();
        selectValue(opt.code);
        closePanel();
      });
      list.appendChild(li);
    });
  }

  function selectValue(code) {
    if (currentValue === code) return;
    currentValue = code;
    updateTriggerText();
    if (onChange) onChange(code);
  }

  // The CSS anchors the panel to the trigger's right edge, which walks off the
  // screen on a phone — position it against the viewport instead.
  const reposition = () => placeDropdown(panel, trigger, { align: 'end', gap: 8, scrollTarget: list });

  function openPanel() {
    isOpen = true;
    container.classList.add('is-open');
    panel.hidden = false;
    searchInput.value = '';
    renderOptions();
    reposition();
    window.addEventListener('scroll', reposition, true);
    window.addEventListener('resize', reposition);
    setTimeout(() => searchInput.focus(), 50);
  }

  function closePanel() {
    isOpen = false;
    container.classList.remove('is-open');
    panel.hidden = true;
    window.removeEventListener('scroll', reposition, true);
    window.removeEventListener('resize', reposition);
  }

  trigger.addEventListener('click', (e) => {
    e.stopPropagation();
    if (isOpen) closePanel();
    else openPanel();
  });

  searchInput.addEventListener('input', () => {
    renderOptions(searchInput.value);
    reposition(); // filtering changes the height, so the flip decision can change
  });

  // Close when clicking outside
  document.addEventListener('click', (e) => {
    if (!container.contains(e.target)) closePanel();
  });

  // Initialization
  updateTriggerText();
  
  return {
    getValue: () => currentValue,
    setValue: (val) => { currentValue = val; updateTriggerText(); },
    updateOptions: (newOpts) => { options = newOpts; updateTriggerText(); renderOptions(); }
  };
}
