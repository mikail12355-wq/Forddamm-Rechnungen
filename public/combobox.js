// ── Custom Dropdown / Combobox (progressive enhancement für <select class="js-combo">) ──
// Das echte <select> bleibt im DOM (Formularwert, "required", Barrierefreiheits-Fallback),
// wird aber visuell ersetzt durch einen Button + ein eigenes Options-Panel. Jede Auswahl
// setzt select.value und feuert ein natives "change"-Event, damit bestehendes
// onchange="this.form.submit()" bzw. addEventListener('change', ...) unverändert weiterläuft.
(function () {
  let openCombo = null;

  function closeCombo(combo) {
    combo.classList.remove('open');
    combo.querySelector('.combo-btn').setAttribute('aria-expanded', 'false');
    document.removeEventListener('mousedown', combo._outsideHandler);
    document.removeEventListener('keydown', combo._keyHandler);
    if (openCombo === combo) openCombo = null;
  }

  function openComboPanel(combo) {
    if (openCombo && openCombo !== combo) closeCombo(openCombo);
    combo.classList.add('open');
    combo.querySelector('.combo-btn').setAttribute('aria-expanded', 'true');
    openCombo = combo;

    const search = combo.querySelector('.combo-search');
    buildOptionRows(combo);
    if (search) {
      search.value = '';
      filterOptions(combo, '');
      search.focus();
    } else {
      focusOption(combo, currentSelectedRow(combo) || firstVisibleRow(combo));
    }

    combo._outsideHandler = (e) => { if (!combo.contains(e.target)) closeCombo(combo); };
    combo._keyHandler = (e) => handleKeydown(combo, e);
    document.addEventListener('mousedown', combo._outsideHandler);
    document.addEventListener('keydown', combo._keyHandler);
  }

  function currentSelectedRow(combo) {
    return combo.querySelector('.combo-option[aria-selected="true"]');
  }
  function firstVisibleRow(combo) {
    return combo.querySelector('.combo-option:not([style*="display: none"])');
  }
  function visibleRows(combo) {
    return Array.from(combo.querySelectorAll('.combo-option')).filter(r => r.style.display !== 'none');
  }

  function focusOption(combo, row) {
    combo.querySelectorAll('.combo-option.is-focused').forEach(r => r.classList.remove('is-focused'));
    if (!row) return;
    row.classList.add('is-focused');
    row.scrollIntoView({ block: 'nearest' });
  }

  function handleKeydown(combo, e) {
    const rows = visibleRows(combo);
    const focused = combo.querySelector('.combo-option.is-focused');
    const idx = focused ? rows.indexOf(focused) : -1;

    if (e.key === 'Escape') {
      e.preventDefault();
      closeCombo(combo);
      combo.querySelector('.combo-btn').focus();
    } else if (e.key === 'ArrowDown') {
      e.preventDefault();
      focusOption(combo, rows[Math.min(idx + 1, rows.length - 1)] || rows[0]);
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      focusOption(combo, rows[Math.max(idx - 1, 0)] || rows[rows.length - 1]);
    } else if (e.key === 'Enter') {
      e.preventDefault();
      if (focused) selectValue(combo, focused.dataset.value);
    } else if (e.key === 'Tab') {
      closeCombo(combo);
    }
  }

  function filterOptions(combo, query) {
    const q = query.trim().toLowerCase();
    combo.querySelectorAll('.combo-option').forEach(row => {
      row.style.display = !q || row.textContent.toLowerCase().includes(q) ? '' : 'none';
    });
    const empty = combo.querySelector('.combo-empty');
    const anyVisible = visibleRows(combo).length > 0;
    if (empty) empty.style.display = anyVisible ? 'none' : '';
    focusOption(combo, firstVisibleRow(combo));
  }

  function selectValue(combo, value) {
    const select = combo.querySelector('select');
    if (select.value !== value) {
      select.value = value;
      select.dispatchEvent(new Event('change', { bubbles: true }));
    }
    updateLabel(combo);
    closeCombo(combo);
    combo.querySelector('.combo-btn').focus();
  }

  function updateLabel(combo) {
    const select = combo.querySelector('select');
    const btn = combo.querySelector('.combo-btn');
    const opt = select.options[select.selectedIndex];
    btn.textContent = opt ? opt.textContent.trim() : '';
  }

  function buildOptionRows(combo) {
    const select = combo.querySelector('select');
    const list = combo.querySelector('.combo-options');
    list.innerHTML = '';
    Array.from(select.options).forEach((opt, i) => {
      const row = document.createElement('div');
      row.className = 'combo-option';
      row.setAttribute('role', 'option');
      row.id = combo.id + '-opt-' + i;
      row.dataset.value = opt.value;
      row.textContent = opt.textContent.trim();
      if (opt.selected) row.setAttribute('aria-selected', 'true');
      row.addEventListener('click', () => selectValue(combo, opt.value));
      row.addEventListener('mousemove', () => focusOption(combo, row));
      list.appendChild(row);
    });
    if (!select.options.length) {
      const empty = document.createElement('div');
      empty.className = 'combo-empty';
      empty.textContent = 'Keine Einträge';
      list.appendChild(empty);
    }
  }

  function enhance(select, index) {
    if (select.dataset.comboEnhanced) return;
    select.dataset.comboEnhanced = '1';

    const combo = document.createElement('div');
    combo.className = 'combo';
    combo.id = select.id ? select.id + '-combo' : 'combo-' + index;
    // Layout-Inline-Styles (z.B. flex:1, width) galten dem sichtbaren Feld —
    // die übernimmt jetzt der Wrapper, das <select> wird gleich unsichtbar.
    if (select.getAttribute('style')) combo.setAttribute('style', select.getAttribute('style'));
    select.parentNode.insertBefore(combo, select);
    combo.appendChild(select);
    select.classList.add('combo-native-select');
    select.setAttribute('tabindex', '-1');
    select.setAttribute('aria-hidden', 'true');

    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'combo-btn';
    btn.setAttribute('aria-haspopup', 'listbox');
    btn.setAttribute('aria-expanded', 'false');
    combo.appendChild(btn);

    const panel = document.createElement('div');
    panel.className = 'combo-panel';
    panel.setAttribute('role', 'listbox');

    const searchEnabled = select.options.length > 6 && select.dataset.comboSearch !== 'false';
    if (searchEnabled) {
      const search = document.createElement('input');
      search.type = 'text';
      search.className = 'combo-search';
      search.placeholder = 'Suchen …';
      search.addEventListener('input', () => filterOptions(combo, search.value));
      panel.appendChild(search);
    }

    const list = document.createElement('div');
    list.className = 'combo-options';
    panel.appendChild(list);
    combo.appendChild(panel);

    btn.addEventListener('click', () => {
      if (combo.classList.contains('open')) closeCombo(combo);
      else openComboPanel(combo);
    });

    // Hält den Button-Text synchron, auch wenn andere Skripte select.value
    // programmatisch setzen und dabei ein change-Event feuern (siehe
    // einkauf/form.ejs, mitarbeiter/index.ejs openEdit()).
    select.addEventListener('change', () => updateLabel(combo));

    buildOptionRows(combo);
    updateLabel(combo);
  }

  document.querySelectorAll('select.js-combo').forEach(enhance);
})();
