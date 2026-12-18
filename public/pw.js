/* Eye button next to every password box: show / hide what you typed. */
(function () {
  var EN = document.documentElement.lang === 'en';
  var L = function (zh, en) { return EN ? en : zh; };
  document.querySelectorAll('input[type="password"]').forEach(function (input) {
    var wrap = document.createElement('span');
    wrap.className = 'pwwrap';
    input.parentNode.insertBefore(wrap, input);
    wrap.appendChild(input);
    var btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'pweye';
    btn.title = L('显示 / 隐藏密码', 'Show / hide password');
    btn.setAttribute('aria-label', L('显示密码', 'Show password'));
    btn.textContent = '👁';
    btn.addEventListener('click', function () {
      var show = input.type === 'password';
      input.type = show ? 'text' : 'password';
      btn.textContent = show ? '🙈' : '👁';
      btn.setAttribute('aria-label', show ? L('隐藏密码', 'Hide password') : L('显示密码', 'Show password'));
      input.focus();
    });
    wrap.appendChild(btn);
  });
})();
