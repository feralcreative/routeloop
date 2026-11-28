// Copy buttons. A `<button data-copy="ID">` copies the value of the field with that
// id, and a `[data-copied-for="ID"]` beside it says so for two seconds. That note is
// a live region that stays mounted and empty; only its text changes.
//
// THE BUTTON SHIPS `hidden` AND THIS FILE SHOWS IT, so with script off, or in a
// browser with no clipboard, the page is a read-only field to select by hand and no
// button that does nothing.
(function () {
  "use strict";

  function write(field) {
    if (navigator.clipboard && window.isSecureContext) return navigator.clipboard.writeText(field.value);
    // The dev server over a LAN address is not a secure context; this is the path
    // that still works there.
    field.focus();
    field.select();
    return document.execCommand("copy") ? Promise.resolve() : Promise.reject(new Error("copy refused"));
  }

  document.querySelectorAll("button[data-copy]").forEach(function (btn) {
    const field = document.getElementById(btn.dataset.copy);
    if (!field) return;
    const note = document.querySelector('[data-copied-for="' + btn.dataset.copy + '"]');
    let timer = 0;

    // A click in the field selects the whole address, so a rider who ignores the
    // button still gets all of it.
    // On click as well as focus: a click's own caret placement lands after the focus
    // event and would undo the selection.
    field.addEventListener("focus", function () {
      field.select();
    });
    field.addEventListener("click", function () {
      field.select();
    });

    btn.hidden = false;
    btn.addEventListener("click", function () {
      write(field).then(
        function () {
          if (!note) return;
          note.textContent = "Copied";
          clearTimeout(timer);
          timer = setTimeout(function () {
            note.textContent = "";
          }, 2000);
        },
        function () {
          // Nothing was copied, so say what to do instead of saying nothing.
          field.focus();
          field.select();
          if (!note) return;
          clearTimeout(timer);
          note.textContent = "Press Ctrl or Cmd+C to copy";
        },
      );
    });
  });
})();
