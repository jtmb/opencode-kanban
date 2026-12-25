# New card and Find card

Desktop 2.6.4 uses the dialog registration title as the accessible name. It does
not draw the title or a close button. Both views use `gui/lib/card-dialog.js`
to put one native `dialogHeader` above the body. The body has 16 points of
padding at the sides and bottom. New card scrolls the form, not the header.
Find card keeps the search field fixed and lets the results list scroll.

Run `node --test tests/gui_dialogs.test.mjs` from the Kanban directory. The
tests check that there is exactly one native header outside the padded body,
as well as creation, search, keyboard selection and cancellation.
