# Accessibility Code Patterns

Practical, copy-paste-ready patterns for common accessibility requirements. Each pattern is self-contained and linked from the main [SKILL.md](../SKILL.md).

---

## Modal focus trap

Trap keyboard focus inside a modal dialog so Tab/Shift+Tab cycle through its focusable elements and Escape closes it.

```javascript
function openModal(modal) {
  const focusableElements = modal.querySelectorAll(
    'button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])',
  );
  const firstElement = focusableElements[0];
  const lastElement = focusableElements[focusableElements.length - 1];

  modal.addEventListener("keydown", (e) => {
    if (e.key === "Tab") {
      if (e.shiftKey && document.activeElement === firstElement) {
        e.preventDefault();
        lastElement.focus();
      } else if (!e.shiftKey && document.activeElement === lastElement) {
        e.preventDefault();
        firstElement.focus();
      }
    }
    if (e.key === "Escape") {
      closeModal();
    }
  });

  firstElement.focus();
}
```

The native `<dialog>` element handles focus trapping automatically—prefer it when browser support allows.

---

## Skip link

Allows keyboard users to bypass repetitive navigation and jump straight to main content.

```html
<body>
  <a href="#main-content" class="skip-link">Skip to main content</a>
  <header><!-- navigation --></header>
  <main id="main-content" tabindex="-1">
    <!-- main content -->
  </main>
</body>
```

```css
.skip-link {
  position: absolute;
  top: -40px;
  left: 0;
  background: #000;
  color: #fff;
  padding: 8px 16px;
  z-index: 100;
}

.skip-link:focus {
  top: 0;
}
```

---

## Error handling

Announce errors to screen readers and focus the first invalid field on submit.

```html
<form novalidate>
  <div class="field" aria-live="polite">
    <label for="email">Email</label>
    <input
      type="email"
      id="email"
      aria-invalid="true"
      aria-describedby="email-error"
    />
    <p id="email-error" class="error" role="alert">
      Please enter a valid email address (e.g., name@example.com)
    </p>
  </div>
</form>
```

```javascript
form.addEventListener("submit", (e) => {
  const firstError = form.querySelector('[aria-invalid="true"]');
  if (firstError) {
    e.preventDefault();
    firstError.focus();

    const errorSummary = document.getElementById("error-summary");
    errorSummary.textContent = `${errors.length} errors found. Please fix them and try again.`;
    errorSummary.focus();
  }
});
```

---

## Form labels

Every input needs an associated label—either explicit (`for`/`id`) or implicit (wrapping `<label>`).

```html
<!-- ❌ No label association -->
<input type="email" placeholder="Email" />

<!-- ✅ Explicit label -->
<label for="email">Email address</label>
<input type="email" id="email" name="email" autocomplete="email" required />

<!-- ✅ Implicit label -->
<label>
  Email address
  <input type="email" name="email" autocomplete="email" required />
</label>

<!-- ✅ With instructions -->
<label for="password">Password</label>
<input type="password" id="password" aria-describedby="password-requirements" />
<p id="password-requirements">Must be at least 8 characters with one number.</p>
```

---

## Dragging movements

Any action triggered by dragging must offer a single-pointer alternative (WCAG 2.5.7).

```html
<!-- ❌ Drag-only reorder -->
<ul class="sortable-list" draggable="true">
  <li>Item 1</li>
  <li>Item 2</li>
</ul>

<!-- ✅ Drag + button alternatives -->
<ul class="sortable-list">
  <li>
    <span>Item 1</span>
    <button aria-label="Move Item 1 up">↑</button>
    <button aria-label="Move Item 1 down">↓</button>
  </li>
  <li>
    <span>Item 2</span>
    <button aria-label="Move Item 2 up">↑</button>
    <button aria-label="Move Item 2 down">↓</button>
  </li>
</ul>
```

Also applies to sliders, map panning, colour pickers, and similar drag-based widgets—always provide an equivalent click/tap or keyboard path.

---

## ARIA tabs

Tabs require `role="tablist"`, `role="tab"`, and `role="tabpanel"` with proper `aria-selected`, `aria-controls`, and keyboard support.

```html
<div role="tablist" aria-label="Product information">
  <button role="tab" id="tab-1" aria-selected="true" aria-controls="panel-1">
    Description
  </button>
  <button
    role="tab"
    id="tab-2"
    aria-selected="false"
    aria-controls="panel-2"
    tabindex="-1"
  >
    Reviews
  </button>
</div>
<div role="tabpanel" id="panel-1" aria-labelledby="tab-1">
  <!-- Panel content -->
</div>
<div role="tabpanel" id="panel-2" aria-labelledby="tab-2" hidden>
  <!-- Panel content -->
</div>
```

Arrow keys should move focus between tabs; the active tab receives `tabindex="0"` while inactive tabs use `tabindex="-1"`.

---

## Live regions and notifications

Use `aria-live` to announce dynamic content changes to screen readers without moving focus.

```html
<!-- Status updates (polite — waits for pause in speech) -->
<div aria-live="polite" aria-atomic="true" class="status">
  <!-- Content updates announced to screen readers -->
</div>

<!-- Urgent alerts (assertive — interrupts) -->
<div role="alert" aria-live="assertive">
  <!-- Interrupts current announcement -->
</div>
```

```javascript
function showNotification(message, type = "polite") {
  const container = document.getElementById(`${type}-announcer`);
  container.textContent = "";
  requestAnimationFrame(() => {
    container.textContent = message;
  });
}
```

Clear the container before writing to ensure the same message triggers a new announcement.

---

## Screen reader commands

Quick reference for the most common screen reader shortcuts.

| Action        | VoiceOver (Mac)     | NVDA (Windows) |
| ------------- | ------------------- | -------------- |
| Start/Stop    | ⌘ + F5              | Ctrl + Alt + N |
| Next item     | VO + →              | ↓              |
| Previous item | VO + ←              | ↑              |
| Activate      | VO + Space          | Enter          |
| Headings list | VO + U, then arrows | H / Shift + H  |
| Links list    | VO + U              | K / Shift + K  |

---

## Text alternatives

```html
<!-- Descriptive alt -->
<img src="chart.png" alt="Bar chart showing 40% increase in Q3 sales" />

<!-- Decorative image -->
<img src="decorative-border.png" alt="" />

<!-- Complex image with a longer description -->
<figure>
  <img
    src="infographic.png"
    alt="2024 market trends infographic"
    aria-describedby="infographic-desc"
  />
  <figcaption id="infographic-desc">Detailed description</figcaption>
</figure>

<!-- Icon-only button -->
<button aria-label="Open menu">
  <svg aria-hidden="true"></svg>
</button>
```

In Tailwind, use `sr-only` for visually hidden text instead of a custom class. Video needs `<track kind="captions">`; audio needs a transcript.

---

## Color contrast

| Text size                                       | AA minimum | AAA enhanced |
| ----------------------------------------------- | ---------- | ------------ |
| Normal text (under 24px, or under 18.66px bold) | 4.5:1      | 7:1          |
| Large text (24px+, or 18.66px+ bold)            | 3:1        | 4.5:1        |
| UI components, graphics, focus indicators       | 3:1        | 3:1          |

Don't rely on color alone: pair an error color with an icon and text, plus `aria-invalid` and `aria-describedby` on the field.

---

## Focus visible and not obscured

```css
:focus-visible {
  outline: 2px solid currentColor;
  outline-offset: 2px;
}

:focus {
  scroll-margin-top: 80px;
  scroll-margin-bottom: 60px;
}
```

Never remove outlines without a `:focus-visible` replacement. A brand-colored ring must reach 3:1 against every background it lands on. WCAG 2.4.11 (AA): a focused element must not be fully hidden by sticky headers, footers or panels; 2.4.12 (AAA): no part of it may be hidden.

---

## Target size

Targets must be at least 24 x 24 CSS px (2.5.8, AA). Exceptions: inline text links, browser-sized controls, and undersized targets whose 24px circle intersects neither another target nor another undersized target's circle. Aim for 44 x 44 on touch.

```css
button,
[role="button"] {
  min-width: 24px;
  min-height: 24px;
}
```

---

## Keyboard activation for non-native elements

Only when a native element is impossible:

```javascript
element.setAttribute("role", "button");
element.setAttribute("tabindex", "0");
element.addEventListener("click", handleAction);
element.addEventListener("keydown", (e) => {
  if (e.key === "Enter" || e.key === " ") {
    e.preventDefault();
    handleAction();
  }
});
```

Never add this to a native `<button>`: Enter and Space already fire click.

---

## Reduced motion

```css
@media (prefers-reduced-motion: reduce) {
  *,
  *::before,
  *::after {
    animation-duration: 0.01ms !important;
    animation-iteration-count: 1 !important;
    transition-duration: 0.01ms !important;
    scroll-behavior: auto !important;
  }
}
```

Let users extend or turn off time limits (2.2.1), for example a session-expiry dialog with "Extend session".

---

## Forms and authentication (WCAG 2.2)

- Redundant entry (3.3.7): don't ask again for data given earlier in the same flow; auto-fill or offer a "same as billing" option. Exceptions: security re-confirmation and expired content.
- Accessible authentication (3.3.8): no cognitive test unless a mechanism does it for the user (password paste and autofill count; a puzzle that only allows paste does not), an alternative with no unassisted cognitive test exists (passkey, email link, SSO whose own sign-in meets 3.3.8, a one-time code that can be pasted or autofilled), or it uses object recognition (AA only).
- Consistent help (3.2.6): repeated help links or widgets keep the same relative order on every page.

```html
<input type="password" id="password" autocomplete="current-password" />
<button type="button">Sign in with passkey</button>
```

---

## Common issues by impact

| Impact   | Issues                                                                                                    |
| -------- | --------------------------------------------------------------------------------------------------------- |
| Critical | Missing form labels, missing alt text, low contrast, keyboard traps, no focus indicator                   |
| Serious  | Missing page language, broken heading structure, vague link text, autoplaying media, no skip link         |
| Moderate | Unlabeled icons, inconsistent navigation, unidentified errors, timing without controls, missing landmarks |
