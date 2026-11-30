// aa-16 a Show/Hide button, created here so a visitor without JavaScript never sees a dead control
(function () {
  var fields = document.querySelectorAll('input[type="password"][data-toggle-visibility]');

  Array.prototype.forEach.call(fields, function (input) {
    var wrapper = document.createElement('div');
    wrapper.className = 'password-field';
    input.parentNode.insertBefore(wrapper, input);
    wrapper.appendChild(input);

    var button = document.createElement('button');
    // inside a form the default type would submit
    button.type = 'button';
    button.className = 'password-toggle';
    button.textContent = 'Show';
    button.setAttribute('aria-pressed', 'false');
    button.setAttribute('aria-controls', input.id);
    button.setAttribute('aria-label', 'Show password');

    button.addEventListener('click', function () {
      var nowVisible = input.type === 'password';

      // changing type moves the caret in some browsers
      var start = input.selectionStart;
      var end = input.selectionEnd;

      input.type = nowVisible ? 'text' : 'password';
      button.textContent = nowVisible ? 'Hide' : 'Show';
      button.setAttribute('aria-pressed', nowVisible ? 'true' : 'false');
      button.setAttribute('aria-label', nowVisible ? 'Hide password' : 'Show password');

      input.focus();
      if (start !== null && typeof input.setSelectionRange === 'function') {
        try { input.setSelectionRange(start, end); } catch (err) { /* not all types allow it */ }
      }
    });

    wrapper.appendChild(button);
  });
})();
