const express = require('express');
const config = require('../config/env');
const { safeEqual } = require('../utils/crypto');

const router = express.Router();

router.get('/login', (req, res) => {
  if (req.session && req.session.authenticated) {
    return res.redirect('/');
  }
  return res.render('login', { error: null, username: '' });
});

router.post('/login', (req, res) => {
  const { username = '', password = '' } = req.body || {};
  const validUser = safeEqual(username.trim(), config.adminUsername);
  const validPass = safeEqual(password, config.adminPassword);

  if (!validUser || !validPass) {
    return res.status(401).render('login', {
      error: 'Sai tên đăng nhập hoặc mật khẩu.',
      username: username.trim(),
    });
  }

  req.session.authenticated = true;
  req.session.username = config.adminUsername;
  return req.session.save(() => res.redirect('/'));
});

router.post('/logout', (req, res) => {
  req.session.destroy(() => {
    res.clearCookie('zbm.sid');
    res.redirect('/login');
  });
});

module.exports = router;
