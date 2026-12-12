(() => {
  "use strict";

  const MODULE_ID = "artificer-research";
  const TITLE = "Лаборатория изобретателя";
  const statuses = { idea: "Идея", active: "В работе", done: "Завершено", archived: "Архив" };
  const filters = { open: "Все", active: "В работе", done: "Готовые", archived: "Архив" };
  const sections = { tasks: "Подзадачи", journal: "Журнал", description: "Описание" };
  const outcomes = { success: "Получилось", failure: "Не получилось", retry: "Нужен повтор" };
  const referenceTypes = new Set(["Item", "JournalEntry", "JournalEntryPage"]);
  const ALL_ENTRIES = "all";
  const JSON_VERSION = 1;
  const MAX_IMPORT_BYTES = 5 * 1024 * 1024;
  const MAX_MINUTES = 5_999_999;
  const COVER_TYPES = "image/png,image/jpeg,image/webp";
  const MAX_COVER_LENGTH = 60_000;
  // Foundry sends the entire user setting when saving the notebook.
  const COVER_BUDGET = 420_000;
  const entities = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
  const dateFormat = new Intl.DateTimeFormat("ru-RU", { day: "numeric", month: "short", year: "numeric" });

  const escape = (value) => String(value ?? "").replace(/[&<>"']/g, (char) => entities[char]);
  const elapsed = (entries) => entries.reduce((total, entry) => total + entry.minutes, 0);

  function isCover(value) {
    return typeof value === "string" && value.length <= MAX_COVER_LENGTH
      && /^data:image\/(?:webp|png);base64,[A-Za-z0-9+/]+={0,2}$/.test(value);
  }

  async function encodeCover(file) {
    if (!COVER_TYPES.split(",").includes(file.type) || !file.size || file.size > 10 * 1024 * 1024) {
      throw new RangeError("Выбери PNG, JPG или WebP размером до 10 МБ.");
    }

    let bitmap;
    try {
      bitmap = await createImageBitmap(file);
    } catch {
      throw new RangeError("Не удалось открыть выбранную картинку.");
    }

    const canvas = document.createElement("canvas");
    try {
      const context = canvas.getContext("2d");
      if (!context) throw new RangeError("Браузер не смог подготовить обложку.");
      for (const size of [640, 480, 320, 200]) {
        const scale = Math.min(1, size / Math.max(bitmap.width, bitmap.height));
        canvas.width = Math.max(1, Math.round(bitmap.width * scale));
        canvas.height = Math.max(1, Math.round(bitmap.height * scale));
        context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
        const encoded = canvas.toDataURL("image/webp", 0.8);
        if (isCover(encoded)) return encoded;
      }
    } finally {
      bitmap.close();
    }
    throw new RangeError("Не удалось уменьшить картинку для обложки. Попробуй файл поменьше.");
  }

  function checkCovers(projects) {
    const total = projects.reduce((sum, project) => sum + (project.cover?.length ?? 0), 0);
    if (total > COVER_BUDGET) {
      throw new RangeError("В журнале слишком много крупных обложек. Уменьши картинку или убери ненужную обложку.");
    }
  }

  function checkDependencies(items) {
    const dependents = new Map(items.map((item) => [item.id, []]));
    const remaining = new Map();
    const ready = [];
    for (const item of items) {
      const dependencies = item.dependsOn ?? [];
      remaining.set(item.id, dependencies.length);
      if (!dependencies.length) ready.push(item.id);
      for (const id of dependencies) {
        const tasks = dependents.get(id);
        if (!tasks) throw new RangeError("Одна из подзадач, от которых зависит работа, больше не доступна.");
        tasks.push(item.id);
      }
    }

    let visited = 0;
    while (ready.length) {
      const id = ready.pop();
      visited++;
      for (const dependent of dependents.get(id)) {
        const count = remaining.get(dependent) - 1;
        remaining.set(dependent, count);
        if (!count) ready.push(dependent);
      }
    }
    if (visited !== items.length) throw new RangeError("Подзадачи не могут зависеть друг от друга по кругу.");
  }

  function readReference(input) {
    const text = input.trim();
    if (!text) return "";
    const uuid = /^@UUID\[([^\]\r\n]+)\](?:\{[^\r\n]*\})?$/.exec(text)?.[1] ?? text;
    const parts = uuid.split(".");
    if (uuid.length > 300 || !/^[a-zA-Z0-9_-]+(?:\.[a-zA-Z0-9_-]+)+$/.test(uuid)
      || !(referenceTypes.has(parts.at(-2)) || (parts[0] === "Compendium" && parts.length === 4))) {
      throw new RangeError("Вставь UUID предмета, журнала или страницы Foundry (или ссылку @UUID[…]).");
    }
    return uuid;
  }

  function checkEntry(entry) {
    if (!entry.minutes && !entry.note.trim() && !entry.outcome && !entry.reference) {
      throw new RangeError("Укажи время, наблюдение, результат опыта или ссылку.");
    }
  }

  function parseImport(text) {
    let data;
    try {
      data = JSON.parse(text.replace(/^\uFEFF/, ""));
    } catch {
      throw new RangeError("В файле некорректный JSON.");
    }
    if (data?.format !== MODULE_ID || data.version !== JSON_VERSION) {
      throw new RangeError(`Нужен JSON для «Лаборатории изобретателя», версия формата ${JSON_VERSION}.`);
    }

    function field(value, maxLength, label) {
      if (typeof value !== "string" || value.length > maxLength || (label && !value.trim())) {
        throw new RangeError(label ? `Проверь поле «${label}» в файле импорта.` : "Один из текстов в файле слишком длинный или некорректный.");
      }
      return value;
    }

    function time(value = 0) {
      if (!Number.isInteger(value) || value < 0 || value > MAX_MINUTES) {
        throw new RangeError("Время в JSON должно быть целым числом минут от 0 до 5 999 999.");
      }
      return value;
    }

    function records(rows, read) {
      if (!Array.isArray(rows)) throw new RangeError("В файле отсутствует список проектов, подзадач или записей.");
      const ids = new Set();
      return rows.map((row) => {
        const id = row?.id;
        if (typeof id !== "string" || !/^[a-zA-Z0-9_-]{1,128}$/.test(id) || ids.has(id)) {
          throw new RangeError("В файле есть некорректный или повторяющийся идентификатор.");
        }
        ids.add(id);
        return { id, ...read(row) };
      });
    }

    const projects = records(data.projects, (project) => {
      if (typeof project.status !== "string" || !Object.hasOwn(statuses, project.status)) {
        throw new RangeError("В файле указан неизвестный статус проекта.");
      }
      const items = records(project.items, (item) => {
        if (item.id === ALL_ENTRIES || typeof item.checked !== "boolean") {
          throw new RangeError("Некорректные данные подзадачи.");
        }
        const dependsOn = item.dependsOn ?? [];
        if (!Array.isArray(dependsOn) || new Set(dependsOn).size !== dependsOn.length) {
          throw new RangeError("Некорректный список зависимостей подзадачи.");
        }
        const conditions = records(item.conditions ?? [], (condition) => {
          const minutes = time(condition.minutes);
          if (!minutes) throw new RangeError("Укажи время для каждого условного плана.");
          return { label: field(condition.label, 160, "Условие"), minutes };
        });
        const conditionId = item.conditionId ?? "";
        if (conditionId !== "" && !conditions.some((condition) => condition.id === conditionId)) {
          throw new RangeError("Выбранное условие отсутствует в списке планов подзадачи.");
        }
        return {
          text: field(item.text, 160, "Название подзадачи"),
          checked: item.checked,
          targetMinutes: time(item.targetMinutes),
          waitingFor: field(item.waitingFor ?? "", 1000).trim(),
          dependsOn,
          conditions,
          conditionId,
        };
      });
      checkDependencies(items);
      const taskIds = new Set(items.map((item) => item.id));
      const entries = records(project.entries, (entry) => {
        const taskId = entry.taskId ?? "";
        if (taskId !== "" && !taskIds.has(taskId)) throw new RangeError("Запись ссылается на отсутствующую подзадачу.");
        const minutes = time(entry.minutes);
        const note = field(entry.note ?? "", 5000);
        const outcome = entry.outcome ?? "";
        if (outcome !== "" && (typeof outcome !== "string" || !Object.hasOwn(outcomes, outcome))) {
          throw new RangeError("В файле указан неизвестный результат опыта.");
        }
        const reference = readReference(field(entry.reference ?? "", 500));
        const record = { minutes, taskId, note, outcome, reference, session: field(entry.session ?? "", 80) };
        if (isQuickHour({ ...record, quickHour: entry.quickHour })) record.quickHour = true;
        checkEntry(record);
        if (entry.createdAt !== undefined) {
          if (!Number.isSafeInteger(entry.createdAt) || Math.abs(entry.createdAt) > 8.64e15) {
            throw new RangeError("Некорректная дата записи.");
          }
          record.createdAt = entry.createdAt;
        }
        if (entry.format === "strike-markers") record.format = entry.format;
        return record;
      });
      const cover = project.cover ?? null;
      if (cover !== null && !isCover(cover)) throw new RangeError("В файле есть обложка неподдерживаемого формата или размера.");
      return {
        title: field(project.title, 100, "Название проекта"),
        goal: field(project.goal ?? "", 5000),
        status: project.status,
        targetMinutes: time(project.targetMinutes),
        cover,
        items,
        entries,
      };
    });
    if (!projects.length) throw new RangeError("В файле нет проектов для импорта.");
    return { name: field(data.name ?? "", 160), projects };
  }

  function newId() {
    // getRandomValues is also available on Foundry hosts served over HTTP.
    const bytes = crypto.getRandomValues(new Uint8Array(12));
    return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
  }

  function duration(minutes) {
    const hours = Math.floor(minutes / 60);
    const remainder = minutes % 60;
    if (!hours) return `${remainder} мин`;
    return remainder ? `${hours} ч ${remainder} мин` : `${hours} ч`;
  }

  function badge(status) {
    return `<span class="ar-badge" data-status="${escape(status)}">${escape(statuses[status])}</span>`;
  }

  function durationFields(legend, minutes, prefix = "") {
    return `<fieldset class="ar-duration">
      <legend>${legend}</legend>
      <label>Часы <input name="${prefix}hours" type="number" min="0" max="99999" step="1" value="${Math.floor(minutes / 60)}"></label>
      <label>Минуты <input name="${prefix}minutes" type="number" min="0" max="59" step="1" value="${minutes % 60}"></label>
    </fieldset>`;
  }

  function progressMarkup(spent, plan, label) {
    if (!plan) return "";
    return `<progress aria-label="${escape(label)}" value="${Math.min(spent, plan)}" max="${plan}"></progress>`;
  }

  function blockersFor(item, itemsById) {
    const waiting = (item.dependsOn ?? []).map((id) => itemsById.get(id)).filter((other) => !other?.checked);
    const reasons = [];
    if (item.waitingFor) reasons.push(`Не хватает: ${item.waitingFor}`);
    if (waiting.length) reasons.push(`Ждёт подзадачи: ${waiting.map((other) => other?.text ?? "Подзадача недоступна").join(", ")}`);
    return reasons;
  }

  function projectSummary(project) {
    const itemsById = new Map(project.items.map((item) => [item.id, item]));
    const minutesByTask = new Map();
    let generalMinutes = 0;
    let spent = 0;
    for (const entry of project.entries) {
      spent += entry.minutes;
      if (itemsById.has(entry.taskId)) {
        minutesByTask.set(entry.taskId, (minutesByTask.get(entry.taskId) ?? 0) + entry.minutes);
      } else {
        generalMinutes += entry.minutes;
      }
    }

    const tasks = project.items.map((item) => {
      const condition = item.conditions?.find(({ id }) => id === item.conditionId);
      const plan = condition?.minutes ?? item.targetMinutes ?? 0;
      const spent = minutesByTask.get(item.id) ?? 0;
      return {
        item, plan, spent, condition,
        remaining: plan ? Math.max(plan - spent, 0) : null,
        blockers: item.checked ? [] : blockersFor(item, itemsById),
      };
    });
    const taskPlan = tasks.reduce((total, task) => total + task.plan, 0);
    return {
      tasks,
      spent,
      generalMinutes,
      taskPlan,
      plan: project.targetMinutes || taskPlan,
      checked: project.items.filter((item) => item.checked).length,
    };
  }

  function remainingText(remaining) {
    if (remaining === null) return "Без оценки";
    return remaining ? `Осталось ${duration(remaining)}` : "План исчерпан";
  }

  function coverImage(project, className) {
    return isCover(project?.cover)
      ? `<img class="${className}" src="${escape(project.cover)}" alt="" decoding="async">`
      : "";
  }

  function blockerMarkup(blockers) {
    return `<p class="ar-blockers">${escape(blockers.join("\n"))}</p>`;
  }

  function nextTasksMarkup(project, tasks, budget) {
    if (project.status === "done" || project.status === "archived") return "";
    const unfinished = tasks.filter(({ item }) => !item.checked);
    if (!unfinished.length) return "";
    const available = unfinished.filter(({ blockers }) => !blockers.length);
    const waiting = unfinished.filter(({ blockers }) => blockers.length);
    const next = budget === null ? available.slice(0, 1)
      : available.filter(({ remaining }) => remaining !== null && remaining > 0 && remaining <= budget);
    const taskLink = (item) => `<button type="button" class="ar-plan-link" data-ar="plan-task"
      data-id="${escape(project.id)}" data-task-id="${escape(item.id)}">${escape(item.text)}</button>`;
    return `<div class="ar-next">
      <h3>${budget === null ? "Следующий шаг" : `Шаги на ${duration(budget)}`}</h3>
      ${next.length ? `<ul class="ar-list">${next.map(({ item, remaining, condition }) => `
        <li class="ar-next-task">${taskLink(item)}
          <span class="ar-muted">${remainingText(remaining)}${condition ? ` · ${escape(condition.label)}` : ""}</span>
        </li>`).join("")}</ul>` : `<p class="ar-muted">${available.length
          ? "Нет доступных шагов с остатком по плану в пределах этого времени." : "Нет доступных шагов."}</p>`}
      ${waiting.length ? `<ul class="ar-list ar-next-waiting">${waiting.map(({ item, blockers }) => `
        <li>${taskLink(item)}${blockerMarkup(blockers)}</li>`).join("")}</ul>` : ""}
    </div>`;
  }

  function timePercent(spent, plan) {
    return plan > 0 ? Math.round(100 * spent / plan) : null;
  }

  function completionBadge(percent) {
    const text = percent === null ? "—" : `${percent}%`;
    const label = percent === null ? "Время не запланировано" : `Использовано времени: ${text}`;
    return `<span class="ar-completion-percent${percent > 100 ? " ar-completion-over" : percent === 100 ? " ar-completion-done" : ""}"
      title="${label}"><span class="ar-visually-hidden">${label}</span><span aria-hidden="true">${text}</span></span>`;
  }

  function isQuickHour(entry) {
    return entry.quickHour === true && entry.minutes === 60 &&
      !entry.note && !entry.session && !entry.outcome && !entry.reference;
  }

  function quickHourIndex(project, taskId) {
    return project.entries.findIndex((entry) => (entry.taskId ?? "") === taskId && isQuickHour(entry));
  }

  function removeQuickHour(project, taskId) {
    if (project.status === "archived") throw new RangeError("Проект в архиве.");
    const index = quickHourIndex(project, taskId);
    if (index < 0) throw new RangeError("На этой строке нет быстрой записи, которую можно отменить.");
    project.entries.splice(index, 1);
  }

  function quickHourButtons(project, item = null) {
    const id = escape(project.id);
    const taskId = item?.id ?? "";
    const target = escape(item?.text ?? project.title);
    const data = `data-id="${id}" data-task-id="${escape(taskId)}"`;
    const disabled = quickHourIndex(project, taskId) < 0 ? " disabled" : "";
    return `<span class="ar-quick-hours">
      <button type="button" class="ar-small" data-ar="plan-quick-hour" ${data} aria-label="Добавить 1 час: ${target}">+1 час</button>
      <button type="button" class="ar-small" data-ar="plan-undo-hour" ${data}${disabled}
        title="Отменить последний час, добавленный быстрой кнопкой" aria-label="Отменить быстрый час: ${target}">−1 час</button>
    </span>`;
  }

  function planTimeButton(project, item = null) {
    const text = item ? "Записать время" : "Записать время в проект";
    const label = `Записать время: ${item?.text ?? project.title}`;
    return `<button type="button" class="${item ? "ar-small" : "ar-primary"} ar-plan-time-add" data-ar="plan-add-time"
      data-id="${escape(project.id)}" data-task-id="${escape(item?.id ?? "")}" aria-label="${escape(label)}">${text}</button>`;
  }

  function planTaskTimeMarkup(project, tasks, canLog) {
    return `<section class="ar-plan-task-time">
      <h3>Подзадачи <span class="ar-muted">· ${tasks.length}</span></h3>
      ${tasks.length ? `<ul class="ar-list">
        ${tasks.map(({ item, spent, plan }) => `
          <li class="ar-plan-task-time-row">
            <div class="ar-plan-task-name">
              <div class="ar-plan-task-title-line">${completionBadge(timePercent(spent, plan))}<strong>${escape(item.text)}</strong></div>
              <small class="ar-muted">${item.checked ? "Готово" : "Не завершена"} · Записано: ${duration(spent)}</small>
            </div>
            ${canLog ? `<div class="ar-plan-task-actions">${planTimeButton(project, item)}${quickHourButtons(project, item)}</div>` : ""}
          </li>`).join("")}
      </ul>` : '<p class="ar-muted">Подзадач пока нет. Их можно добавить, открыв проект.</p>'}
    </section>`;
  }

  function planRowsMarkup(projects, budget, canEdit) {
    return projects.map((project) => {
      const { spent, plan, checked, tasks } = projectSummary(project);
      const canLog = canEdit && project.status !== "archived";
      return `
        <li class="ar-plan-card${project.status === "archived" ? " ar-plan-card-archived" : ""}">
          <header class="ar-plan-card-header">
            <div class="ar-plan-identity">
              ${completionBadge(timePercent(spent, plan))}
              ${coverImage(project, "ar-plan-thumb") || '<span class="ar-plan-thumb ar-plan-icon" aria-hidden="true">⌘</span>'}
              <div><h3>${escape(project.title)}</h3>${badge(project.status)}</div>
            </div>
            <div class="ar-plan-card-actions">
              <button type="button" data-ar="plan-project" data-id="${escape(project.id)}"
                aria-label="Открыть проект: ${escape(project.title)}">Открыть проект</button>
              ${canLog ? planTimeButton(project) + quickHourButtons(project) : ""}
            </div>
          </header>
          <div class="ar-plan-card-metrics">
            <div class="ar-plan-metric">
              <span class="ar-muted">Время: факт / план</span>
              <strong>${duration(spent)} <small>/ ${plan ? duration(plan) : "без плана"}</small></strong>
              ${progressMarkup(spent, plan, `Время проекта: ${project.title}`)}
            </div>
            <div class="ar-plan-metric">
              <span class="ar-muted">Подзадачи выполнены</span>
              <strong>${checked} из ${project.items.length}</strong>
              ${progressMarkup(checked, project.items.length, `Подзадачи проекта: ${project.title}`)}
            </div>
          </div>
          ${planTaskTimeMarkup(project, tasks, canLog)}
          ${budget !== null ? nextTasksMarkup(project, tasks, budget) : ""}
        </li>`;
    }).join("");
  }

  function planMarkup(projects, budget, canEdit) {
    return `
      <header class="ar-overview ar-plan-heading">
        <h2>Общий план</h2>
        <p class="ar-muted">${canEdit ? "Записывай время кнопкой рядом с проектом или нужной подзадачей." : "Здесь видно время и прогресс проектов и подзадач."}</p>
      </header>
      ${projects.length ? `
        <details class="ar-plan-tools"${budget !== null ? " open" : ""}>
          <summary>Подобрать подзадачи по времени</summary>
          <label>Доступно минут
            <input class="ar-time-budget" type="number" min="1" max="${MAX_MINUTES}" step="1" value="${budget ?? ""}" placeholder="Например, 60">
          </label>
          <p class="ar-muted">Покажем, какие шаги укладываются в это время.</p>
        </details>
        <ul class="ar-list ar-plan-list">${planRowsMarkup(projects, budget, canEdit)}</ul>` : `
        <section class="ar-section ar-empty">
          <p>Пока нет проектов.</p>
          ${canEdit ? '<button type="button" class="ar-primary" data-ar="new-project">+ Новый проект</button>' : ""}
        </section>`}`;
  }

  function taskOptions(items, selectedId) {
    return items.map(({ id, text }) =>
      `<option value="${escape(id)}" ${id === selectedId ? "selected" : ""}>${escape(text)}</option>`).join("");
  }

  function conditionSelect(item, condition, canEdit) {
    if (!item.conditions?.length) return "";
    const baseTime = item.targetMinutes ? duration(item.targetMinutes) : "без оценки";
    return `<label class="ar-condition-select">Применить условие
      <select data-ar-condition="${escape(item.id)}" ${canEdit ? "" : "disabled"}>
        <option value="">Обычный план — ${baseTime}</option>
        ${item.conditions.map(({ id, label, minutes }) => `
          <option value="${escape(id)}" ${id === condition?.id ? "selected" : ""}>${escape(label)} — ${duration(minutes)}</option>`).join("")}
      </select>
    </label>`;
  }

  function tasksMarkup(project, tasks, checked, canEdit) {
    return `
      <div class="ar-row ar-rule">
        <h3>Подзадачи</h3><span class="ar-muted">${checked} / ${project.items.length} выполнено</span>
      </div>
      ${canEdit ? `<form class="ar-add-item">
        <input name="item" aria-label="Название подзадачи" placeholder="Новая подзадача" maxlength="160" required>
        <div class="ar-inline-plan" role="group" aria-label="План времени подзадачи">
          <span>План</span>
          <input name="hours" aria-label="Часы по плану" type="number" min="0" max="99999" step="1" placeholder="ч">
          <input name="minutes" aria-label="Минуты по плану" type="number" min="0" max="59" step="1" placeholder="мин">
        </div>
        <button type="submit" class="ar-primary">+ Добавить</button>
      </form>` : ""}
      ${tasks.length ? `<ul class="ar-list">${tasks.map(({ item, spent, plan, remaining, condition, blockers }) => {
        const address = escape(item.id);
        return `
          <li class="ar-task${item.checked ? " ar-checked" : ""}" data-task-id="${address}" tabindex="-1">
            <div class="ar-row">
              <label>
                <input type="checkbox" data-ar-check="${address}" ${item.checked ? "checked" : ""} ${!canEdit || blockers.length ? "disabled" : ""}>
                <span>${escape(item.text)}</span>
              </label>
              ${canEdit ? `<div class="ar-actions">${recordActions(item.id, "item", "подзадачу")}</div>` : ""}
            </div>
            ${blockers.length ? blockerMarkup(blockers) : ""}
            <div class="ar-row ar-task-time">
              <span><strong>${duration(spent)}</strong> учтено · ${plan ? `${duration(plan)} по плану` : "Без оценки"}
                ${!item.checked && plan ? ` · ${remainingText(remaining)}` : ""}</span>
              <div class="ar-actions">
                <button type="button" class="ar-small" data-ar="task-journal" data-id="${address}">Журнал</button>
                ${canEdit ? `<button type="button" class="ar-small" data-ar="add-hour" data-task-id="${address}">+1 час</button>` : ""}
              </div>
            </div>
            ${progressMarkup(spent, plan, `Время подзадачи: ${item.text}`)}
            ${conditionSelect(item, condition, canEdit)}
          </li>`;
        }).join("")}</ul>` : `<p class="ar-muted">${canEdit
          ? "Разбей проект на шаги и задай для каждого план времени." : "В этом проекте пока нет подзадач."}</p>`}`;
  }

  function journalMarkup(project, filter, taskNames, canOpenReference, canEdit) {
    const visible = project.entries.filter((entry) => {
      if (filter === ALL_ENTRIES) return true;
      const taskId = taskNames.has(entry.taskId) ? entry.taskId : "";
      return taskId === filter;
    });
    const address = `data-task-id="${filter === ALL_ENTRIES ? "" : escape(filter)}"`;
    return `
      <div class="ar-row ar-rule">
        <h3>Журнал работы</h3>
        ${canEdit ? `<button type="button" class="ar-primary ar-small" data-ar="new-entry" ${address}>+ Запись</button>` : ""}
      </div>
      <div class="ar-row ar-journal-tools">
        <select class="ar-entry-filter" aria-label="Фильтр записей по подзадаче">
          <option value="${ALL_ENTRIES}" ${filter === ALL_ENTRIES ? "selected" : ""}>Все записи</option>
          <option value="" ${filter === "" ? "selected" : ""}>Общая работа</option>
          ${taskOptions(project.items, filter)}
        </select>
        ${canEdit ? `<button type="button" class="ar-small" data-ar="add-hour" ${address}>+1 час</button>` : ""}
      </div>
      ${visible.length ? `<ol class="ar-list">${visible.map((entry) => `
        <li class="ar-entry">
          <div class="ar-row">
            <div class="ar-entry-heading">
              <strong>${entry.minutes ? duration(entry.minutes) : "Наблюдение"}</strong>
              <span class="ar-tag">${escape(taskNames.get(entry.taskId) ?? "Общая работа")}</span>
              ${entry.outcome ? `<span class="ar-badge ar-outcome" data-outcome="${escape(entry.outcome)}">${escape(outcomes[entry.outcome])}</span>` : ""}
              <span class="ar-muted">${escape(entry.session || (entry.createdAt ? dateFormat.format(entry.createdAt) : ""))}</span>
            </div>
            ${canEdit ? `<div class="ar-actions">${recordActions(entry.id, "entry", "запись")}</div>` : ""}
          </div>
          ${entry.note ? `<p class="ar-note">${entryNote(entry)}</p>` : ""}
          ${entry.reference ? `<div class="ar-entry-reference">${canOpenReference
            ? `<button type="button" class="ar-small" data-ar="open-reference" data-id="${escape(entry.id)}" title="${escape(entry.reference)}">Открыть в Foundry</button>`
            : `<p class="ar-muted">Ссылка Foundry: ${escape(entry.reference)}</p>`}</div>` : ""}
        </li>`).join("")}</ol>` : '<p class="ar-muted">В этом разделе пока нет записей.</p>'}`;
  }

  function entryNote(entry) {
    const text = escape(entry.note);
    return entry.format === "strike-markers" ? text.replace(/~~([\s\S]+?)~~/g, "<s>$1</s>") : text;
  }

  function detailMarkup(project, section, entryFilter, { canEdit, canOpenReference }) {
    const { spent, plan, generalMinutes, taskPlan, checked, tasks } = projectSummary(project);
    const counts = { tasks: project.items.length, journal: project.entries.length };
    const canEditRecords = canEdit && project.status !== "archived";
    let content;
    if (section === "tasks") content = tasksMarkup(project, tasks, checked, canEditRecords);
    else if (section === "journal") {
      const taskNames = new Map(project.items.map((item) => [item.id, item.text]));
      content = journalMarkup(project, entryFilter, taskNames, canOpenReference, canEditRecords);
    } else {
      content = `
        <h3 class="ar-rule">Цель проекта</h3>
        <p class="ar-note">${escape(project.goal) || "Цель пока не описана."}</p>
        <dl class="ar-breakdown">
          <dt>В подзадачах</dt><dd>${duration(spent - generalMinutes)}</dd>
          <dt>Общая работа</dt><dd>${duration(generalMinutes)}</dd>
          <dt>План подзадач</dt><dd>${taskPlan ? duration(taskPlan) : "Без плана"}</dd>
        </dl>`;
    }

    return `
      <header class="ar-overview">
        <div class="ar-row">
          <span class="ar-overline">Проект · D&D 5e</span>
          ${canEdit ? '<button type="button" class="ar-small" data-ar="edit-project">Править проект</button>' : ""}
        </div>
        <div class="ar-project-heading">
          ${coverImage(project, "ar-cover")}
          <div class="ar-project-header">
            <h2>${escape(project.title)}</h2>
            <div class="ar-project-meta">
              ${badge(project.status)}
              <span>Всего <strong>${duration(spent)}</strong></span>
              <span>${plan ? `${project.targetMinutes ? "План проекта" : "План подзадач"} <strong>${duration(plan)}</strong>` : "Без плана"}</span>
            </div>
            ${progressMarkup(spent, plan, "Потрачено от плана проекта")}
          </div>
        </div>
      </header>
      <nav class="ar-tabs" aria-label="Разделы проекта">
        ${Object.entries(sections).map(([key, title]) => `
          <button type="button" data-ar="section" data-id="${key}" aria-pressed="${key === section}">
            ${title}${counts[key] ? ` <span class="ar-count">${counts[key]}</span>` : ""}
          </button>`).join("")}
      </nav>
      <section class="ar-section">${content}</section>`;
  }

  function recordActions(id, type, label) {
    const address = `data-id="${escape(id)}"`;
    return `<button type="button" class="ar-icon" data-ar="edit-${type}" ${address} aria-label="Изменить ${label}" title="Изменить ${label}">✎</button>
      <button type="button" class="ar-icon" data-ar="remove-${type}" ${address} aria-label="Удалить ${label}" title="Удалить ${label}">×</button>`;
  }

  function conditionFields({ id = newId(), label = "", minutes = 0 } = {}) {
    return `<div class="ar-condition-edit">
      <input type="hidden" name="condition-id" value="${escape(id)}">
      <div class="ar-row">
        <label>Когда применяется <input name="condition-label" maxlength="160" required value="${escape(label)}" placeholder="Например, есть нужная руда"></label>
        <button type="button" class="ar-icon" aria-label="Убрать условный план" data-ar="remove-condition">×</button>
      </div>
      ${durationFields("Время при этом условии", minutes, "condition-")}
    </div>`;
  }

  // A Foundry actor sheet is already a form. Parse our own forms in a
  // detached template so the HTML parser does not strip their opening tags.
  function setNotebookMarkup(element, markup) {
    const template = element.ownerDocument.createElement("template");
    template.innerHTML = markup;
    element.replaceChildren(template.content);
  }

  const notebookListeners = new WeakMap();

  function mountNotebook(root, store) {
    notebookListeners.get(root)?.abort();
    const listeners = new AbortController();
    notebookListeners.set(root, listeners);
    const onNotebook = (name, callback) => root.addEventListener(name, callback, { signal: listeners.signal });
    const canEdit = Boolean(store.update);
    const viewOptions = { canEdit, canOpenReference: Boolean(store.openReference) };
    root.className = "ar-notebook";
    root.lang = "ru";
    setNotebookMarkup(root, `
      <div class="ar-workspace">
        <aside class="ar-sidebar" aria-label="Проекты лаборатории">
          <div class="ar-identity">
            <span class="ar-seal" aria-hidden="true">⚗</span>
            <div>
              <h1>Лаборатория</h1>
              <p class="ar-mode">${escape(store.label)}</p>
            </div>
          </div>
          <h2 class="ar-rule">Проекты</h2>
          <button type="button" class="ar-plan-toggle" data-ar="plan" aria-pressed="true">Общий план</button>
          ${canEdit ? `<div class="ar-project-tools">
            <button type="button" class="ar-primary" data-ar="new-project">+ Новый проект</button>
            <button type="button" data-ar="import-file">Импорт JSON</button>
            <button type="button" data-ar="export-file">Экспорт JSON</button>
          </div>
          <input type="file" class="ar-import-file" accept=".json,application/json" hidden>
          ${store.hasLegacy?.() ? '<button type="button" data-ar="import-legacy">Перенести прежние исследования</button>' : ""}` : ""}
          <input class="ar-search" type="search" aria-label="Поиск проектов" placeholder="Поиск по названию">
          <div class="ar-filters" aria-label="Фильтр списка проектов">
            ${Object.entries(filters).map(([key, title]) => `<button type="button" data-ar="filter" data-id="${key}">${title}</button>`).join("")}
          </div>
          <div class="ar-projects"></div>
        </aside>
        <div class="ar-detail"></div>
      </div>
      <div class="ar-message" role="status" aria-live="polite"></div>
      <dialog class="ar-dialog" aria-label="Редактирование">
        <form>
          <h2></h2>
          <fieldset class="ar-fields" data-editor-fields></fieldset>
          <p class="ar-error" role="alert"></p>
          <div class="ar-actions ar-dialog-actions">
            <button type="button" data-ar="cancel">Отмена</button>
            <button type="submit" class="ar-primary">Сохранить</button>
          </div>
        </form>
      </dialog>`);

    const search = root.querySelector(".ar-search");
    const sidebar = root.querySelector(".ar-projects");
    const detail = root.querySelector(".ar-detail");
    const planButton = root.querySelector("[data-ar=plan]");
    const message = root.querySelector(".ar-message");
    const fileInput = root.querySelector(".ar-import-file");
    const dialog = root.querySelector("dialog");
    const editor = dialog.querySelector("form");
    const editorFields = editor.querySelector("[data-editor-fields]");
    const editorError = editor.querySelector(".ar-error");
    const editorSubmit = editor.querySelector("[type=submit]");

    let projects;
    try {
      projects = store.read();
      if (!Array.isArray(projects)) throw new TypeError("Expected a list of research projects");
    } catch (error) {
      for (const button of root.querySelectorAll(".ar-project-tools button")) button.disabled = true;
      message.textContent = "Не удалось открыть сохранённый журнал.";
      console.error(TITLE, error);
      return;
    }

    let selectedId;
    let onPlan = true;
    let budget = null;
    let filter = "open";
    let section = "tasks";
    let entryFilter = ALL_ENTRIES;
    let pending = false;
    let submitEdit;

    function selectProject(id) {
      if (id === selectedId) return;
      selectedId = id;
      section = "tasks";
      entryFilter = ALL_ENTRIES;
    }

    function openProject(project) {
      onPlan = false;
      search.value = "";
      filter = project.status === "archived" ? "archived" : "open";
      selectProject(project.id);
    }

    function taskRow(id) {
      return detail.querySelector(`.ar-task[data-task-id="${CSS.escape(id)}"]`);
    }

    function render() {
      const query = search.value.trim().toLocaleLowerCase("ru");
      const visible = projects.filter((project) => {
        const matchesStatus = filter === "open" ? project.status !== "archived" : project.status === filter;
        return matchesStatus && project.title.toLocaleLowerCase("ru").includes(query);
      });
      const selected = onPlan ? undefined : visible.find((project) => project.id === selectedId) ?? visible[0];
      if (!onPlan) {
        selectProject(selected?.id);
        if (entryFilter && entryFilter !== ALL_ENTRIES && !selected?.items.some((item) => item.id === entryFilter)) {
          entryFilter = ALL_ENTRIES;
        }
      }

      if (!store.hasLegacy?.()) root.querySelector("[data-ar=import-legacy]")?.remove();
      planButton.setAttribute("aria-pressed", String(onPlan));
      for (const button of root.querySelectorAll("[data-ar=filter]")) {
        button.setAttribute("aria-pressed", String(button.dataset.id === filter));
      }

      sidebar.innerHTML = visible.map((project) => {
        const { spent, plan } = projectSummary(project);
        return `
        <button type="button" class="ar-project" data-ar="select" data-id="${escape(project.id)}" aria-pressed="${project === selected}">
          <span class="ar-project-title-line">${completionBadge(timePercent(spent, plan))}<strong>${escape(project.title)}</strong></span>
          <span class="ar-row">${badge(project.status)} <span>${duration(elapsed(project.entries))}</span></span>
        </button>`;
      }).join("") || '<p class="ar-muted">Проектов нет.</p>';
      if (onPlan) detail.innerHTML = planMarkup(projects, budget, canEdit);
      else if (selected) setNotebookMarkup(detail, detailMarkup(selected, section, entryFilter, viewOptions));
      else detail.innerHTML = `
        <section class="ar-section ar-empty">
          <h2>${projects.length ? "Нет подходящих проектов" : "С чего начнём?"}</h2>
          <p>${projects.length ? "Попробуй другой фильтр или поисковый запрос." : "Создай проект для идеи, навыка или изобретения."}</p>
          ${canEdit ? '<button type="button" class="ar-primary" data-ar="new-project">+ Новый проект</button>' : ""}
        </section>`;
    }

    function showEditor(title, fields, change, { label = "Сохранить", ...options } = {}) {
      editor.querySelector("h2").textContent = title;
      dialog.setAttribute("aria-label", title);
      editorFields.innerHTML = fields;
      editorError.textContent = "";
      editorSubmit.textContent = label;
      submitEdit = { change, ...options };
      dialog.showModal();
      editorFields.querySelector("input, textarea, select")?.focus();
    }

    async function save(change, { next, onSuccess, prepare, update = store.update } = {}) {
      if (pending || !canEdit) return;
      pending = true;
      editorSubmit.disabled = true;
      editorFields.disabled = true;
      root.querySelector(".ar-workspace").inert = true;
      message.textContent = "Сохранение…";

      try {
        const prepared = prepare ? await prepare() : undefined;
        projects = await update((current) => change(current, prepared));
        onSuccess?.();
        next?.();
        render();
        message.textContent = "Сохранено";
      } catch (error) {
        const text = error instanceof RangeError ? error.message : "Не удалось сохранить. Попробуй ещё раз.";
        message.textContent = text;
        if (dialog.open) editorError.textContent = text;
        console.error(TITLE, error);
      } finally {
        pending = false;
        editorSubmit.disabled = false;
        editorFields.disabled = false;
        root.querySelector(".ar-workspace").inert = false;
      }
    }

    function updateProject(id, update) {
      return (updated) => {
        const project = updated.find((project) => project.id === id);
        if (!project) throw new RangeError("Карточка больше не доступна. Открой журнал заново.");
        update(project);
      };
    }

    function requiredText(value, label) {
      const text = value.trim();
      if (!text) throw new RangeError(label);
      return text;
    }

    function formDuration(values) {
      return Number(values.get("hours")) * 60 + Number(values.get("minutes"));
    }

    function editProject(project) {
      const id = project?.id ?? newId();
      const initialStatus = project?.status ?? "idea";
      showEditor(project ? "Править проект" : "Новый проект", `
        <label>Название <input name="title" maxlength="100" required value="${escape(project?.title)}" placeholder="Например, светящийся компас"></label>
        <label>Цель <textarea name="goal" rows="3" maxlength="5000" placeholder="Что хочется узнать или сделать?">${escape(project?.goal)}</textarea></label>
        <label>Статус <select name="status">${Object.entries(statuses).map(([key, text]) =>
          `<option value="${key}" ${key === initialStatus ? "selected" : ""}>${text}</option>`).join("")}</select></label>
        ${durationFields("План проекта (0 — взять сумму подзадач)", project?.targetMinutes ?? 0)}
        <label>Обложка из файла <input type="file" name="cover" accept="${COVER_TYPES}"></label>
        <p class="ar-muted">PNG, JPG или WebP до 10 МБ. Картинка будет уменьшена для карточки.</p>
        ${isCover(project?.cover) ? `<div class="ar-current-cover">
          ${coverImage(project, "ar-cover")}
          <label><input type="checkbox" name="removeCover"> Убрать обложку</label>
        </div>` : ""}`, (values, updated, cover) => {
        const details = {
          title: requiredText(values.get("title"), "Введи название проекта."),
          goal: values.get("goal").trim(),
          status: values.get("status"),
          targetMinutes: formDuration(values),
        };
        if (cover !== undefined) details.cover = cover;
        if (project) updateProject(id, (current) => Object.assign(current, details))(updated);
        else updated.unshift({ id, ...details, items: [], entries: [] });
      }, {
        prepare: (values) => {
          const file = values.get("cover");
          if (file?.name) return encodeCover(file);
          if (values.has("removeCover")) return null;
        },
        next: () => openProject(projects.find((project) => project.id === id)),
      });
    }

    function editTask(project, task) {
      const dependencies = new Set(task.dependsOn);
      const otherTasks = project.items.filter((item) => item.id !== task.id);
      showEditor("Править подзадачу", `
        <label>Название <input name="item" maxlength="160" value="${escape(task.text)}" required></label>
        ${durationFields("Обычный план (0 — без оценки)", task.targetMinutes ?? 0)}
        <fieldset class="ar-editor-group">
          <legend>Зависимости и материалы</legend>
          <label>Чего пока не хватает <textarea name="waitingFor" rows="2" maxlength="1000" placeholder="Материал, чертёж или другой результат">${escape(task.waitingFor)}</textarea></label>
          <p class="ar-muted">Убери причину, когда всё нужное появится.</p>
          ${otherTasks.length ? `<div class="ar-dependencies" role="group" aria-label="Сначала выполнить">
            <p class="ar-muted">Сначала выполнить:</p>
            ${otherTasks.map((item) => `<label>
              <input type="checkbox" name="dependency" value="${escape(item.id)}" ${dependencies.has(item.id) ? "checked" : ""}>
              <span>${escape(item.text)}${item.checked ? " (выполнено)" : ""}</span>
            </label>`).join("")}
          </div>` : ""}
        </fieldset>
        <fieldset class="ar-editor-group">
          <legend>Условные планы</legend>
          <p class="ar-muted">Добавь варианты оценки. Применимое условие можно выбрать в карточке подзадачи.</p>
          <div class="ar-condition-fields">${(task.conditions ?? []).map(conditionFields).join("")}</div>
          <button type="button" class="ar-small" data-ar="add-condition">+ Условие</button>
        </fieldset>`,
      (values, updated) => updateProject(project.id, (current) => {
        const item = findRecord(current.items, task.id);
        const labels = values.getAll("condition-label");
        const hours = values.getAll("condition-hours");
        const minutes = values.getAll("condition-minutes");
        const conditions = values.getAll("condition-id").map((id, index) => {
          const label = requiredText(labels[index], "Опиши, когда применяется условие.");
          const time = Number(hours[index]) * 60 + Number(minutes[index]);
          if (!time) throw new RangeError("Укажи время для каждого условного плана.");
          return { id, label, minutes: time };
        });
        Object.assign(item, {
          text: requiredText(values.get("item"), "Введи название подзадачи."),
          targetMinutes: formDuration(values),
          waitingFor: values.get("waitingFor").trim(),
          dependsOn: values.getAll("dependency"),
          conditions,
          conditionId: conditions.some(({ id }) => id === item.conditionId) ? item.conditionId : "",
        });
        checkDependencies(current.items);
      })(updated));
    }

    function writeEntry(project, details, entryId) {
      if (project.status === "archived") throw new RangeError("Проект в архиве. Сначала верни его в работу.");
      if (details.taskId && !project.items.some((item) => item.id === details.taskId)) {
        throw new RangeError("Подзадача больше не доступна. Открой запись заново.");
      }
      checkEntry(details);
      if (entryId) {
        const existing = findRecord(project.entries, entryId);
        Object.assign(existing, details);
        delete existing.quickHour;
      } else project.entries.unshift({ id: newId(), createdAt: Date.now(), ...details });
    }

    function editEntry(project, entry, taskId = "") {
      const selectedTask = entry ? entry.taskId : taskId;
      showEditor(entry ? "Править запись" : "Запись в журнал", `
        ${durationFields("Потраченное время", entry?.minutes ?? 0)}
        <label>Куда учесть время <select name="task">
          <option value="">Общая работа по проекту</option>
          ${taskOptions(project.items, selectedTask)}
        </select></label>
        <label>Сессия или игровая дата <input name="session" maxlength="80" value="${escape(entry?.session)}" placeholder="Необязательно"></label>
        <label>Что выяснилось? <textarea name="note" rows="4" maxlength="5000" placeholder="Ход работы, результат или новая гипотеза">${escape(entry?.note)}</textarea></label>
        <label>Результат опыта <select name="outcome">
          <option value="">Не указан</option>
          ${Object.entries(outcomes).map(([key, text]) => `
            <option value="${key}" ${key === entry?.outcome ? "selected" : ""}>${text}</option>`).join("")}
        </select></label>
        <label>Предмет или журнал Foundry
          <input name="reference" maxlength="500" value="${escape(entry?.reference)}" placeholder="UUID или ссылка @UUID[…]">
        </label>`,
      (values, updated) => {
        const details = {
          minutes: formDuration(values),
          taskId: values.get("task"),
          session: values.get("session").trim(),
          note: values.get("note").trim(),
          outcome: values.get("outcome"),
          reference: readReference(values.get("reference")),
        };
        updateProject(project.id, (current) => writeEntry(current, details, entry?.id))(updated);
      });
    }

    function findRecord(records, id) {
      const record = records.find((record) => record.id === id);
      if (!record) throw new RangeError("Эта запись уже недоступна.");
      return record;
    }

    function removeRecord(project, id, key, title) {
      const text = key === "items"
        ? "Записи этой подзадачи останутся в общей работе проекта, а зависимости от неё будут сняты."
        : "Запись будет удалена из журнала проекта.";
      showEditor(title, `<p>${text}</p>`, (_, updated) => {
        updateProject(project.id, (current) => {
          current[key] = current[key].filter((record) => record.id !== id);
          if (key === "items") {
            for (const entry of current.entries) {
              if (entry.taskId === id) delete entry.taskId;
            }
            for (const item of current.items) {
              if (item.dependsOn?.includes(id)) item.dependsOn = item.dependsOn.filter((dependency) => dependency !== id);
            }
          }
        })(updated);
      }, { label: "Удалить" });
    }

    async function openReference(button, entry) {
      button.disabled = true;
      try {
        await store.openReference(entry.reference);
      } catch (error) {
        message.textContent = error instanceof RangeError ? error.message : "Не удалось открыть ссылку в Foundry.";
      } finally {
        button.disabled = false;
      }
    }

    function exportProjects() {
      try {
        const savedProjects = store.read();
        if (!Array.isArray(savedProjects)) throw new TypeError("Expected a list of research projects");
        if (!savedProjects.length) {
          message.textContent = "В этом журнале пока нет проектов для экспорта.";
          return;
        }

        const data = { format: MODULE_ID, version: JSON_VERSION, name: store.label.slice(0, 160), projects: savedProjects };
        const file = new Blob([JSON.stringify(data)], { type: "application/json" });
        const download = root.ownerDocument.createElement("a");
        download.hidden = true;
        download.download = `${MODULE_ID}-${new Date().toISOString().slice(0, 10)}.json`;
        const url = URL.createObjectURL(file);
        try {
          download.href = url;
          root.ownerDocument.body.append(download);
          download.click();
        } finally {
          download.remove();
          setTimeout(() => URL.revokeObjectURL(url), 1000);
        }
        message.textContent = file.size > MAX_IMPORT_BYTES
          ? "Файл скачивается, но превышает лимит импорта (5 МБ)."
          : `Проектов в файле: ${savedProjects.length}.`;
      } catch (error) {
        message.textContent = error instanceof RangeError ? error.message : "Не удалось экспортировать журнал.";
        console.error(TITLE, error);
      }
    }

    fileInput?.addEventListener("change", async () => {
      const file = fileInput.files[0];
      fileInput.value = "";
      if (!file) return;
      let imported;
      try {
        if (file.size > MAX_IMPORT_BYTES) throw new RangeError("Файл импорта больше 5 МБ.");
        imported = parseImport(await file.text());
      } catch (error) {
        message.textContent = error instanceof RangeError ? error.message : "Не удалось прочитать файл.";
        return;
      }
      if (pending || dialog.open || !root.isConnected) return;
      const known = new Set(projects.map((project) => project.id));
      const additions = imported.projects.filter((project) => !known.has(project.id));
      if (!additions.length) {
        message.textContent = "Все проекты из файла уже есть в этом журнале.";
        return;
      }
      const taskCount = additions.reduce((total, project) => total + project.items.length, 0);
      const entryCount = additions.reduce((total, project) => total + project.entries.length, 0);
      const first = additions[0];
      showEditor("Импорт проектов", `
        <p><strong>${escape(imported.name || file.name)}</strong></p>
        <p>Проектов: ${additions.length} · Подзадач: ${taskCount} · Записей: ${entryCount}</p>
        <p>Проекты, которые уже есть в журнале, будут пропущены.</p>`, (_, updated) => {
        const existing = new Set(updated.map((project) => project.id));
        updated.unshift(...imported.projects.filter((project) => !existing.has(project.id)));
      }, {
        label: "Импортировать",
        next: () => openProject(first),
      });
    });

    search.addEventListener("input", render);

    detail.addEventListener("input", ({ target }) => {
      if (!target.matches(".ar-time-budget")) return;
      if (!target.validity.valid) {
        target.setAttribute("aria-invalid", "true");
        return;
      }
      target.removeAttribute("aria-invalid");
      budget = target.value ? target.valueAsNumber : null;
      detail.querySelector(".ar-plan-list").innerHTML = planRowsMarkup(projects, budget, canEdit);
    });

    dialog.addEventListener("cancel", (event) => {
      if (pending) event.preventDefault();
    });
    dialog.addEventListener("keydown", (event) => event.stopPropagation());

    onNotebook("submit", (event) => {
      if (event.target !== editor && !event.target.matches(".ar-add-item")) return;
      event.preventDefault();
      event.stopPropagation();
      if (pending || !canEdit) return;
      const values = new FormData(event.target);
      if (event.target === editor) {
        editorError.textContent = "";
        const { change, prepare, ...options } = submitEdit;
        void save((updated, prepared) => change(values, updated, prepared), {
          ...options,
          prepare: prepare ? () => prepare(values) : undefined,
          onSuccess: () => dialog.close(),
        });
      } else if (event.target.matches(".ar-add-item")) {
        void save(updateProject(selectedId, (project) => {
          const text = requiredText(values.get("item"), "Введи название подзадачи.");
          project.items.push({ id: newId(), text, checked: false, targetMinutes: formDuration(values) });
        }), { next: () => queueMicrotask(() => root.querySelector(".ar-add-item input")?.focus()) });
      }
    });

    onNotebook("change", (event) => {
      event.stopPropagation();
      if (event.target.matches(".ar-entry-filter")) {
        entryFilter = event.target.value;
        render();
        detail.querySelector(".ar-entry-filter")?.focus();
        return;
      }
      if (!canEdit) return;
      const conditionTaskId = event.target.dataset.arCondition;
      if (conditionTaskId) {
        const conditionId = event.target.value;
        const current = projects.find((project) => project.id === selectedId);
        const item = findRecord(current.items, conditionTaskId);
        event.target.value = item.conditionId ?? "";
        void save(updateProject(selectedId, (project) => {
          const task = findRecord(project.items, conditionTaskId);
          if (conditionId && !task.conditions?.some(({ id }) => id === conditionId)) {
            throw new RangeError("Условие больше не доступно.");
          }
          task.conditionId = conditionId;
        }), { next: () => queueMicrotask(() => taskRow(conditionTaskId)?.querySelector("select")?.focus()) });
        return;
      }
      const id = event.target.dataset.arCheck;
      if (!id) return;
      const checked = event.target.checked;
      event.target.checked = !checked;
      void save(updateProject(selectedId, (project) => {
        const item = findRecord(project.items, id);
        if (checked && blockersFor(item, new Map(project.items.map((item) => [item.id, item]))).length) {
          throw new RangeError("Сначала выполни зависимости и убери причины ожидания.");
        }
        item.checked = checked;
      }));
    });

    onNotebook("click", (event) => {
      const button = event.target.closest("button[data-ar]");
      if (!button || !root.contains(button) || pending) return;
      event.preventDefault();
      event.stopPropagation();
      const { ar, id, taskId = "" } = button.dataset;
      const project = projects.find((project) => project.id === selectedId);
      switch (ar) {
        case "filter":
          filter = id;
          render();
          break;
        case "plan":
          onPlan = true;
          render();
          break;
        case "plan-quick-hour":
        case "plan-undo-hour": {
          if (!canEdit) break;
          void save(updateProject(id, (current) => {
            if (ar === "plan-undo-hour") removeQuickHour(current, taskId);
            else writeEntry(current, { minutes: 60, taskId, session: "", note: "", outcome: "", reference: "", quickHour: true });
          }), { next: () => queueMicrotask(() => {
            detail.querySelector(`[data-ar=plan-quick-hour][data-id="${CSS.escape(id)}"][data-task-id="${CSS.escape(taskId)}"]`)?.focus();
          }) });
          break;
        }
        case "plan-add-time": {
          const target = projects.find((item) => item.id === id);
          if (canEdit && target && target.status !== "archived") editEntry(target, undefined, taskId);
          break;
        }
        case "plan-project":
        case "plan-task":
          openProject(projects.find((project) => project.id === id));
          if (taskId) section = "tasks";
          render();
          if (taskId) taskRow(taskId)?.focus();
          else detail.querySelector(canEdit ? "[data-ar=edit-project]" : ".ar-tabs button[aria-pressed=true]")?.focus();
          break;
        case "select":
          onPlan = false;
          selectProject(id);
          render();
          root.querySelector(".ar-project[aria-pressed=true]")?.focus();
          break;
        case "section":
          section = id;
          render();
          detail.querySelector(".ar-tabs button[aria-pressed=true]")?.focus();
          break;
        case "task-journal":
          section = "journal";
          entryFilter = id;
          render();
          detail.querySelector(".ar-entry-filter")?.focus();
          break;
        case "new-project":
          editProject();
          break;
        case "edit-project":
          editProject(project);
          break;
        case "import-file":
          fileInput.click();
          break;
        case "export-file":
          if (canEdit) exportProjects();
          break;
        case "import-legacy":
          showEditor("Скопировать личные записи в общую лабораторию?", `
            <p>Копии увидят все, кто может полностью открыть лист этого персонажа.
            Личные оригиналы останутся без изменений.</p>`, () => {},
          { label: "Перенести", update: store.importLegacy });
          break;
        case "edit-item":
          editTask(project, findRecord(project.items, id));
          break;
        case "add-condition": {
          const fields = editorFields.querySelector(".ar-condition-fields");
          fields.insertAdjacentHTML("beforeend", conditionFields());
          fields.lastElementChild.querySelector("[name=condition-label]").focus();
          break;
        }
        case "remove-condition":
          button.closest(".ar-condition-edit").remove();
          editorFields.querySelector("[data-ar=add-condition]").focus();
          break;
        case "add-hour":
          void save(updateProject(selectedId, (current) => {
            writeEntry(current, { minutes: 60, taskId, session: "", note: "", outcome: "", reference: "", quickHour: true });
          }), {
            next: () => queueMicrotask(() => {
              detail.querySelector(`[data-ar=add-hour][data-task-id="${CSS.escape(taskId)}"]`)?.focus();
            }),
          });
          break;
        case "new-entry":
          editEntry(project, undefined, taskId);
          break;
        case "edit-entry":
          editEntry(project, findRecord(project.entries, id));
          break;
        case "open-reference":
          void openReference(button, findRecord(project.entries, id));
          break;
        case "remove-item":
          removeRecord(project, id, "items", "Удалить подзадачу?");
          break;
        case "remove-entry":
          removeRecord(project, id, "entries", "Удалить запись?");
          break;
        case "cancel":
          dialog.close();
          break;
      }
    });

    render();
  }

  function demoProjects() {
    return [
      {
        id: "compass",
        title: "Светящийся компас",
        status: "active",
        goal: "Понять, как заставить стрелку указывать на ближайший источник магии, даже в темноте.",
        targetMinutes: 0,
        items: [
          { id: "lens", text: "Собрать оправу и закрепить линзу", checked: true, targetMinutes: 90 },
          { id: "silver", text: "Проверить серебряную стрелку на разных кристаллах", checked: false, targetMinutes: 210 },
          { id: "body", text: "Изготовить корпус, который не глушит сигнал", checked: false, targetMinutes: 180 },
        ],
        entries: [
          { id: "trial-2", taskId: "silver", minutes: 90, session: "Сессия 7", note: "Стрелка откликается на заряженный кварц, но в стальном корпусе сигнал пропадает." },
          { id: "trial-1", taskId: "lens", minutes: 60, session: "Сессия 6", note: "Оправу собрал, линза держится." },
        ],
      },
      {
        id: "runes", title: "Словарь рун", status: "idea",
        goal: "Сопоставить знаки на обломках с записями из городской библиотеки.",
        targetMinutes: 0, items: [], entries: [],
      },
      {
        id: "ink", title: "Невидимые чернила", status: "done",
        goal: "Оставлять заметки, видимые только при лунном свете.",
        targetMinutes: 180, items: [],
        entries: [{ id: "recipe", minutes: 180, session: "Сессия 5", note: "Рецепт записан в походный блокнот." }],
      },
    ];
  }

  const preview = document.querySelector("[data-ar-preview]");
  if (preview) {
    const key = `${MODULE_ID}.preview`;
    const read = () => JSON.parse(localStorage.getItem(key)) ?? demoProjects();
    mountNotebook(preview, {
      label: "Демо · сохранение в браузере",
      read,
      update: (change) => {
        const projects = read();
        change(projects);
        checkCovers(projects);
        localStorage.setItem(key, JSON.stringify(projects));
        return projects;
      },
    });
    return;
  }

  const { ApplicationV2, HandlebarsApplicationMixin, DialogV2 } = foundry.applications.api;
  const { ActorSheetV2 } = foundry.applications.sheets;
  const NOTEBOOK = "notebook";
  const ACCESS = "characterAccess";
  const ICON = "fa-solid fa-flask";
  const settingWrites = new Map();

  function updateSetting(key, change) {
    // Two open sheets must not save against the same snapshot of a setting.
    const previous = settingWrites.get(key) ?? Promise.resolve();
    const next = previous.catch(() => {}).then(async () => {
      const state = structuredClone(game.settings.get(MODULE_ID, key));
      const result = change(state);
      await game.settings.set(MODULE_ID, key, state);
      return result;
    });
    settingWrites.set(key, next);
    return next;
  }

  function isWorldCharacter(actor) {
    return actor?.type === "character" && game.actors?.get(actor.id) === actor;
  }

  const TAB_ID = "artificer-research-laboratory";
  const SHARED_FLAG = "actorNotebook";
  const NOTEBOOK_ROOT = '<section data-ar-notebook></section>';
  const TIDY_MODULE = "tidy5e-sheet";
  const sharedWrites = new Map();
  let tidyApi;

  function laboratoryEnabled(actor) {
    if (!isWorldCharacter(actor)) return false;
    const grant = game.settings.get(MODULE_ID, ACCESS)[actor.id];
    // An old per-player grant implies the character was already assigned a lab.
    return grant === true || (typeof grant === "string" && grant.length > 0) ||
      (Array.isArray(grant) && grant.length > 0);
  }

  function hasAccess(actor) {
    return laboratoryEnabled(actor) && (game.user.isGM || actor.testUserPermission(game.user, "OBSERVER"));
  }

  function canEditLaboratory(actor) {
    return hasAccess(actor) && actor.canUserModify(game.user, "update");
  }

  function requireAccess(actor) {
    if (!hasAccess(actor)) throw new RangeError("Лаборатория недоступна для этого персонажа.");
  }

  async function openFoundryReference(actor, uuid) {
    requireAccess(actor);
    const target = await foundry.utils.fromUuid(uuid);
    requireAccess(actor);
    if (!referenceTypes.has(target?.documentName)) {
      throw new RangeError("Предмет или журнал не найдены либо недоступны.");
    }
    const isPage = target.documentName === "JournalEntryPage";
    const sheet = isPage ? target.parent?.sheet : target.sheet;
    if (!sheet || !(isPage ? sheet.isPageVisible(target) : sheet.isVisible)) {
      throw new RangeError("Нет доступа к этому документу Foundry.");
    }
    await sheet.render(isPage ? { force: true, pageId: target.id } : { force: true });
  }

  function canManageAccess() {
    return game.user.isGM && game.user.can("SETTINGS_MODIFY");
  }

  function readNotebook(actor) {
    requireAccess(actor);
    const projects = actor.getFlag(MODULE_ID, SHARED_FLAG);
    return Array.isArray(projects) ? projects : [];
  }

  function updateNotebook(actor, change) {
    const next = (sharedWrites.get(actor.id) ?? Promise.resolve()).catch(() => {}).then(async () => {
      if (!canEditLaboratory(actor)) throw new RangeError("Нет прав на изменение лаборатории.");
      const projects = structuredClone(readNotebook(actor));
      change(projects);
      checkCovers(projects);
      await actor.setFlag(MODULE_ID, SHARED_FLAG, projects);
      return projects;
    });
    sharedWrites.set(actor.id, next);
    const clear = () => { if (sharedWrites.get(actor.id) === next) sharedWrites.delete(actor.id); };
    next.then(clear, clear);
    return next;
  }

  function mountActorNotebook(root, actor) {
    if (!root || !hasAccess(actor)) return;
    const oldProjects = () => {
      const legacy = game.settings.get(MODULE_ID, NOTEBOOK);
      return [...(legacy.characters?.[actor.id] ?? []), ...(legacy.projects ?? [])];
    };
    const store = {
      label: `Лаборатория персонажа «${actor.name}»`,
      read: () => readNotebook(actor),
      openReference: (uuid) => openFoundryReference(actor, uuid),
    };
    if (canEditLaboratory(actor)) {
      store.update = (change) => updateNotebook(actor, change);
      store.hasLegacy = () => {
        const known = new Set(readNotebook(actor).map((project) => project.id));
        return oldProjects().some((project) => !known.has(project.id));
      };
      store.importLegacy = () => updateNotebook(actor, (projects) => {
        const known = new Set(projects.map((project) => project.id));
        for (const project of oldProjects()) {
          if (known.has(project.id)) continue;
          projects.push(structuredClone(project));
          known.add(project.id);
        }
      });
    }
    mountNotebook(root, store);
  }

  function notebookId(actor) {
    return `${MODULE_ID}-${actor.id}`;
  }

  class ResearchNotebook extends HandlebarsApplicationMixin(ApplicationV2) {
    static DEFAULT_OPTIONS = {
      classes: ["artificer-research-window"],
      window: { icon: ICON, resizable: true, contentClasses: ["ar-window-content"] },
      position: { width: 1000, height: 740 },
    };

    static PARTS = {
      notebook: { template: `modules/${MODULE_ID}/notebook.hbs` },
    };

    constructor(actor) {
      super({ id: notebookId(actor), window: { title: `${TITLE} - ${actor.name}` } });
      this.actor = actor;
    }

    _canRender(options) {
      return hasAccess(this.actor) && super._canRender(options);
    }

    async _onRender(context, options) {
      await super._onRender(context, options);
      mountActorNotebook(this.element.querySelector("[data-ar-notebook]"), this.actor);
    }
  }

  async function openNotebook(actor) {
    requireAccess(actor);
    const current = foundry.applications.instances.get(notebookId(actor));
    if (current) {
      if (current.minimized) await current.maximize();
      current.bringToFront();
      return;
    }
    await new ResearchNotebook(actor).render({ force: true });
  }

  async function toggleLaboratory(actor) {
    if (!canManageAccess() || !isWorldCharacter(actor)) return;
    const enabled = !laboratoryEnabled(actor);
    const label = enabled ? "Выдать лабораторию" : "Убрать лабораторию";
    const confirmed = await DialogV2.confirm({
      window: { title: `${label} — ${actor.name}` },
      content: enabled
        ? "<p>Вкладку увидят все, кто может полностью открыть лист этого персонажа. Владельцы смогут редактировать общий журнал.</p>"
        : "<p>Вкладка исчезнет для всех. Записи сохранятся и снова станут доступны, если вернуть лабораторию.</p>",
      rejectClose: false,
    });
    if (!confirmed) return;
    await updateSetting(ACCESS, (grants) => {
      if (!canManageAccess() || !isWorldCharacter(actor)) throw new Error("Недостаточно прав для настройки лаборатории.");
      if (enabled) grants[actor.id] = true;
      else delete grants[actor.id];
    });
    ui.notifications.info(enabled ? "Лаборатория выдана персонажу." : "Лаборатория отключена; записи сохранены.");
  }

  function sheetAction(action, label, icon, onClick) {
    return {
      action, label, icon,
      onClick: async () => {
        try {
          await onClick();
        } catch (error) {
          console.error(TITLE, error);
          ui.notifications.error(`${label}: ${error.message}`);
        }
      },
    };
  }

  function addNotebookControls(sheet, controls) {
    const actor = sheet.actor ?? sheet.document;
    if (!isWorldCharacter(actor)) return;
    if (hasAccess(actor) && !tidyApi?.isTidy5eSheet?.(sheet)) {
      controls.push(sheetAction("ar-open-laboratory", TITLE, ICON, () => openNotebook(actor)));
    }
    if (canManageAccess()) {
      const label = laboratoryEnabled(actor) ? "Убрать лабораторию" : "Выдать лабораторию";
      controls.push(sheetAction("ar-configure-access", label, "fa-solid fa-user-gear", () => toggleLaboratory(actor)));
    }
  }

  function renderTidyNotebook({ app, tabContentsElement }) {
    mountActorNotebook(tabContentsElement?.querySelector("[data-ar-notebook]"), app.actor ?? app.document);
  }

  Hooks.once("tidy5e-sheet.ready", (api) => {
    tidyApi = api;
    api.registerCharacterTab(new api.models.HtmlTab({
      title: "Лаборатория",
      tabId: TAB_ID,
      iconClass: ICON,
      enabled: ({ actor, document }) => hasAccess(actor ?? document),
      html: NOTEBOOK_ROOT,
      onRender: renderTidyNotebook,
    }));
  });

  // Tidy's explicit per-sheet or world tab order can exclude newly registered tabs.
  // Place this actor-granted tab in the current render without rewriting user preferences.
  Hooks.on("tidy5e-sheet.prepareSheetContext", (actor, app, context) => {
    if (!tidyApi?.isTidy5eSheet?.(app) || !hasAccess(actor) || !Array.isArray(context.tabs)) return;
    if (!context.tabs.some((tab) => tab.id === TAB_ID)) {
      context.tabs.push({
        id: TAB_ID, title: "Лаборатория", iconClass: ICON,
        content: { type: "html", html: NOTEBOOK_ROOT, renderScheme: "handlebars", cssClass: "" },
        onRender: renderTidyNotebook,
      });
    }
  });

  function refreshAccess() {
    for (const app of [...foundry.applications.instances.values()]) {
      if ((app instanceof ActorSheetV2 || tidyApi?.isTidy5eSheet?.(app)) &&
          app.rendered && isWorldCharacter(app.actor ?? app.document)) {
        void app.render({ force: false }).catch((error) => console.error(TITLE, error));
      }
      if (app instanceof ResearchNotebook && !hasAccess(app.actor)) void app.close();
    }
  }

  Hooks.once("init", () => {
    game.settings.register(MODULE_ID, NOTEBOOK, {
      scope: "user", config: false, type: Object, default: { projects: [], characters: {} },
    });
    game.settings.register(MODULE_ID, ACCESS, {
      scope: "world", config: false, type: Object, default: {}, onChange: refreshAccess,
    });
  });

  Hooks.on("getHeaderControlsActorSheetV2", addNotebookControls);
  Hooks.on("updateActor", (_actor, changes) => {
    if ("ownership" in changes) refreshAccess();
  });
  Hooks.on("deleteActor", refreshAccess);
  Hooks.on("updateUser", (_user, changes) => {
    if ("role" in changes) refreshAccess();
  });
  Hooks.on("deleteUser", refreshAccess);
})();
