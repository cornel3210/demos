(() => {
  const { h, api, modal, closeModal, form, input, notify, fill } = D
  const otp = (name, label) => input(name, label, { inputmode: 'numeric', maxlength: 10, autocomplete: 'one-time-code', required: true })
  const info = () => D.state.info
  let turnstile

  function human() {
    const box = h('div')
    const site = info().site
    if (!site) return box
    const render = () => window.turnstile.render(box, { sitekey: site })
    if (window.turnstile) render()
    else {
      const s = h('script', { src: 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit', async: true })
      s.onload = render
      document.head.append(s)
    }
    return box
  }

  const password = () => input('password', 'Operator password', { type: 'password', minlength: 12, maxlength: 128, autocomplete: 'current-password', required: true })

  async function finish(credential, v, ctx = {}) {
    const r = await api('finish', { response: credential, bootstrap: v.bootstrap, password: v.password })
    const message = ctx.mode === 'verify' ? 'Verified. Please repeat the action.' : 'Signed in'
    if (r.factorRequired) {
      return modal('Complete verification', h('p', {}, 'Enter the requested codes within five minutes.'),
        form(async f => {
          await api('factor', { emailCode: f.emailCode, totp: f.totp })
          if (ctx.settings) return security()
          done(message)
        }, 'Verify codes',
        r.email && otp('emailCode', 'Code from your email'), r.totp && otp('totp', 'Authenticator app code')))
    }
    if (r.activationRequired) {
      return modal('Account created',
        h('p', {}, 'Your account is not active yet. Enter the new code we emailed you to submit your ID and selfie for approval.'),
        form(async f => { const { code } = await api('options', { mode: 'activate', code: f.code }); reviewForm(code) },
          'Continue', otp('code', 'Email code')))
    }
    if (ctx.settings) return security()
    done(message)
  }

  async function done(message) {
    closeModal()
    await D.refresh()
    notify(message)
    if (D.state.me?.operator && message === 'Signed in') D.operatorConsole()
  }

  async function passkey(mode, v, ctx = {}, preset) {
    const r = preset || await api('options', { mode, handle: v.handle, code: v.code, response: v['cf-turnstile-response'] })
    if (r.emailRequired) {
      return modal('Verify email', form(async f => passkey('linkedLogin', { code: f.code }, ctx), 'Continue with passkey', otp('code', 'Email code')))
    }
    const lib = window.SimpleWebAuthnBrowser
    const credential = await lib[r.enroll ? 'startRegistration' : 'startAuthentication']({ optionsJSON: r.options })
    return finish(credential, v, { ...ctx, mode })
  }

  const providerNames = { google: 'Google', facebook: 'Facebook', apple: 'Apple', microsoft: 'Microsoft' }
  const socialButtons = (linked, available = info().socialProviders || []) => {
    const list = [...new Set([...available, ...(linked || [])])]
    if (!list.length) return null
    return h('div', {},
      h('h3', {}, linked ? 'Connected accounts' : 'Or continue with a provider'),
      list.map(id => linked?.includes(id)
        ? h('button', { class: 'secondary', onclick: async () => { await api('social', { action: 'unlink', provider: id }); security() } }, 'Disconnect ' + providerNames[id])
        : h('button', { class: 'secondary', onclick: async () => { const { url } = await api('social', { action: 'start', provider: id, link: !!linked }); location.assign(url) } },
          (linked ? 'Connect ' : 'Continue with ') + providerNames[id])),
      h('p', { class: 'muted' }, 'A passkey is still required. To connect a provider to your account, use Security after signing in.'))
  }

  D.social = async status => {
    history.replaceState(null, '', location.pathname)
    if (status === 'failed') return modal('Sign-in not completed', h('p', {}, 'The provider declined or the request expired. Start again from the sign-in screen.'))
    if (status === 'linked') return security()
    try {
      const r = await api('social', { action: 'continue' })
      if (!r.signup) return passkey('login', {}, {}, r)
      modal('Not connected yet',
        h('p', {}, `To connect ${providerNames[r.signup]} to an existing account, sign in with your email and passkey, then open Security.`),
        h('button', { class: 'secondary', onclick: () => D.signIn() }, 'Sign in to an existing account'),
        info().mailEnabled ? h('button', { onclick: () => join(r.signup) }, 'Create an account with ' + providerNames[r.signup]) : h('p', {}, 'Registration is closed.'))
    } catch (e) { notify(e.message) }
  }

  function recover() {
    modal('Recover account',
      h('p', {}, 'Use one saved recovery code and your verified mailbox (or the operator password). A new passkey replaces all old ones. Recovery signs out every device and removes connected accounts, your authenticator, trusted browsers and remaining codes.'),
      form(async v => {
        const r = await api('recovery', { action: 'start', handle: v.handle, backup: v.backup })
        const replace = options => modal('Replace passkeys',
          form(async f => {
            const response = await window.SimpleWebAuthnBrowser.startRegistration({ optionsJSON: options })
            const done = await api('finish', { response, password: f.password })
            if (done.recovered) {
              modal('Account recovered', h('p', {}, 'Sign in with your new passkey, then generate new recovery codes and set up your authenticator again.'),
                h('button', { onclick: () => D.signIn() }, 'Sign in'))
            }
          }, 'Create replacement passkey', r.operator && password()))
        if (r.emailRequired) {
          return modal('Verify recovery email', form(async f => {
            const next = await api('recovery', { action: 'confirm', code: f.code })
            replace(next.options)
          }, 'Continue', otp('code', 'Email recovery code')))
        }
        replace(r.options)
      }, 'Start recovery', input('handle', 'Email or operator', { autocomplete: 'username', required: true }),
      input('backup', 'Recovery code', { type: 'password', autocomplete: 'off', maxlength: 48, required: true })))
  }

  D.signIn = function signIn() {
    const i = info()
    if (!i.ready) return modal('Sign in', h('p', {}, 'Passkeys need HTTPS or localhost. Open the site at its configured address.'))
    if (i.setup) {
      return modal('Set up the operator',
        h('p', {}, 'First run only. Use the setup code from the identityhub container (/var/lib/identityhub/operator-setup) and choose a password of 12+ characters.'),
        form(v => passkey('setup', v), 'Enroll operator passkey',
          input('bootstrap', 'Private setup code', { type: 'password', autocomplete: 'off', required: true }), password()))
    }
    const pw = h('div')
    const handle = input('handle', 'Email or operator', { autocomplete: 'username webauthn', required: true })
    handle.querySelector('input').addEventListener('input', e => {
      pw.replaceChildren(...(e.target.value.trim().toLowerCase() === 'operator' ? [password()] : []))
    })
    modal('Sign in', form(v => passkey('login', v), 'Sign in with passkey', handle, pw, human()),
      h('p', {}, h('button', { class: 'link', onclick: recover }, 'Recover account')),
      i.mailEnabled ? h('p', {}, 'New here? ', h('button', { class: 'link', onclick: () => join() }, 'Create an account'))
        : h('p', { class: 'muted' }, 'Registration is closed until email delivery is configured.'),
      socialButtons())
  }

  function join(provider) {
    modal(provider ? 'Create account with ' + providerNames[provider] : 'Create account',
      h('p', {}, 'Adults only. Verify your email and create a passkey. A second code will let you submit an ID and selfie for manual approval; you can participate once approved.'),
      form(async v => {
        if (provider) await api('social', { action: 'signup', provider, email: v.handle, response: v['cf-turnstile-response'] })
        else await api('email', { email: v.handle, response: v['cf-turnstile-response'] })
        modal('Verify email', form(f => passkey('join', f), 'Create passkey', otp('code', 'Email verification code')))
      }, 'Email my code', input('handle', 'Email address', { type: 'email', required: true }), human()))
  }

  const read = file => new Promise((resolve, reject) => {
    const r = new FileReader()
    r.onload = () => resolve(r.result.split(',')[1])
    r.onerror = reject
    r.readAsDataURL(file)
  })

  function reviewForm(code) {
    modal('Submit for review',
      h('div', { class: 'box' }, h('b', {}, 'Private · operator only'),
        h('p', {}, 'Write ', h('b', {}, code), ' on paper and take a selfie holding it beside your face. Files are removed after the decision.')),
      form(async (v, f) => {
        const document = f.elements.document.files[0]
        const selfie = f.elements.selfie.files[0]
        if (!document || !selfie || document.size + selfie.size > 11e6) throw Error('Select both images (11 MB combined at most).')
        await api('register', { name: v.name, role: v.role, consent: v.consent === 'on', document: await read(document), selfie: await read(selfie) })
        modal('Awaiting review', h('p', {}, 'Your account is not active yet. Sign in with your passkey after the operator approves it.'))
      }, 'Submit for review',
      input('name', 'Display name (shown publicly)', { required: true, maxlength: 60 }),
      h('label', {}, 'I am a', h('select', { name: 'role' }, h('option', { value: 'user' }, 'Regular user (ask questions, leave reviews, message)'),
        h('option', { value: 'owner' }, 'Business owner (list my business, reply to customers)'))),
      h('label', {}, 'Photo ID', h('input', { type: 'file', name: 'document', accept: 'image/jpeg,image/png,image/webp', required: true })),
      h('label', {}, 'Selfie with code', h('input', { type: 'file', name: 'selfie', accept: 'image/jpeg,image/png,image/webp', required: true })),
      h('label', { class: 'row' }, h('input', { type: 'checkbox', name: 'consent', required: true }), 'I am 18+ and agree to manual review of my ID and selfie.')))
  }

  D.verifyAgain = (operator, settings) => modal('Verify your session',
    h('p', {}, settings ? 'Confirm your identity to manage security for five minutes.' : 'Confirm your identity, then repeat the action.'),
    form(v => passkey('verify', v, { settings }), 'Use passkey', operator && password()))

  const mfa = (action, body = {}) => api('mfa', { ...body, action })
  const codesModal = codes => modal('Save your recovery codes',
    h('p', {}, 'Each code works once. Store them offline or in a password manager. They will not be shown again.'),
    h('pre', { class: 'backup-codes' }, codes.join('\n')),
    h('button', { onclick: () => security() }, 'I saved my codes'))

  function confirmChange(title, message, action, ref) {
    modal(title, form(async () => {
      const r = await mfa(action, { ref })
      if (r.codes) codesModal(r.codes)
      else security()
    }, title, h('p', {}, message)), h('button', { class: 'secondary', onclick: () => security() }, 'Cancel'))
  }

  function labelled(title, action, label) {
    modal(title, form(async v => {
      if (action === 'add') {
        const { options } = await mfa('add')
        const response = await window.SimpleWebAuthnBrowser.startRegistration({ optionsJSON: options })
        await api('finish', { response, label: v.label })
      } else await mfa(action, { label: v.label })
      security()
    }, title, input('label', label, { maxlength: 48, required: true })))
  }

  async function security() {
    const me = D.state.me
    let r
    try { r = await mfa('list') } catch (e) { if (e.handled) return; throw e }
    const when = t => new Date(t).toLocaleDateString()
    const b = (text, fn, cls = 'secondary') => h('button', { class: cls, onclick: fn }, text)
    modal('Security',
      h('p', {}, 'A passkey is always required. Changing factors or recovery codes signs out other sessions and clears browser trust.'),
      me.admin ? null : socialButtons(r.social),
      h('h3', {}, 'Passkeys'),
      r.keys.map(k => box(h('b', {}, k.label), r.keys.length > 1 && b('Remove passkey', () => confirmChange('Remove passkey', 'Make sure you can still sign in with a remaining key.', 'remove', k.ref), 'danger'))),
      r.keys.length < 10 && b('Add a passkey', () => labelled('Add a passkey', 'add', 'Passkey name')),
      h('h3', {}, 'Two-step verification'),
      r.totp ? b('Disable authenticator app', () => confirmChange('Disable authenticator', 'Sign-in will no longer ask for an authenticator code.', 'disableTotp'))
        : b('Set up authenticator app', async () => {
          const { qr, secret } = await mfa('beginTotp')
          modal('Set up authenticator',
            h('p', {}, 'Scan with Microsoft Authenticator, Google Authenticator or another TOTP app. Keep the setup key private.'),
            h('img', { class: 'auth-qr', alt: 'Authenticator setup QR code', src: qr }), h('code', {}, secret),
            form(async v => { await mfa('enableTotp', { code: v.code }); security() }, 'Enable authenticator', otp('code', 'Six-digit app code')))
        }),
      me.admin ? h('p', { class: 'muted' }, 'The operator password is required at sign-in.')
        : r.required ? h('p', { class: 'muted' }, 'Email codes are required by this site or your linked account.')
          : r.email ? b('Disable email MFA', () => confirmChange('Disable email MFA', 'Sign-in will no longer ask for an email code.', 'disableEmail'))
            : r.canEmail ? b('Enable email MFA', async () => {
              await mfa('beginEmail')
              modal('Verify email MFA', form(async v => { await mfa('enableEmail', { code: v.code }); security() }, 'Enable email MFA', otp('code', 'Code sent to your email')))
            }) : h('p', { class: 'muted' }, 'Email MFA is unavailable until email delivery is configured.'),
      h('h3', {}, `Recovery codes · ${r.remaining} left`),
      h('p', {}, 'Store these offline. Recovery needs a code plus ' + (me.admin ? 'your operator password.' : 'access to your verified email.')),
      b(r.remaining ? 'Replace recovery codes' : 'Generate recovery codes', () => confirmChange('Generate new codes', 'Previous codes stop working. Save the new set before closing.', 'codes')),
      r.days ? h('div', {}, h('h3', {}, 'Trusted browsers'),
        h('p', {}, `Recognize this browser for ${r.days} days. This never skips verification.`),
        r.trusted.map(d => box(h('b', {}, d.label), d.current && ' · This browser', h('p', {}, 'Until ' + when(d.expires)),
          b('Forget browser', () => confirmChange('Forget browser', 'Other sessions linked to this browser will be signed out.', 'forget', d.ref), 'danger'))),
        r.trusted.some(d => d.current) ? null : b('Trust this browser', () => labelled('Trust this browser', 'trust', 'Browser name'))) : null,
      h('h3', {}, 'Active sessions'),
      h('div', { id: 'sessions' }))
    sessions()
  }
  D.security = security

  async function sessions() {
    const r = await api('devices', {})
    const slot = document.getElementById('sessions')
    if (!slot) return
    fill(slot, r.devices.map(d => box(h('b', {}, d.device), ' · ' + new Date(d.created).toLocaleString(), d.current ? ' · This device'
      : h('button', { class: 'secondary', onclick: async () => { await api('revoke', { ref: d.ref }); sessions() } }, 'Sign out device'))),
    r.alerts.length ? h('h3', {}, 'Security alerts') : null, r.alerts.map(x => h('p', {}, `${x.kind} · ${new Date(x.at).toLocaleString()}`)))
  }

  D.signOut = async () => {
    if (D.state.me?.admin) await api('unimpersonate', {}).catch(() => {})
    await api('logout', {})
    await D.refresh()
    location.hash = '#/'
  }

  const box = (...c) => h('div', { class: 'box' }, ...c)

  async function review(uid) {
    const r = await api('review', { uid })
    const img = (title, data) => h('details', {}, h('summary', {}, title), h('img', { class: 'proof', alt: title, src: 'data:image/webp;base64,' + data }))
    modal('Private identity review',
      h('p', {}, 'Check the ID, expiry, date of birth and likeness. Confirm the selfie shows the handwritten code ', h('b', {}, r.code), '. Reject unreadable, altered or underage submissions.'),
      img('Private ID', r.document), img('Private selfie', r.selfie), r.portrait && img('Portrait', r.portrait),
      form(async v => {
        await api('decision', { ...v, uid, confirm: v.confirm === 'on', result: 'approve' })
        D.operatorConsole()
      }, 'Approve account',
      input('first', 'Legal first name', { required: true }), input('last', 'Legal last name', { required: true }),
      input('dob', 'Date of birth', { type: 'date', required: true }),
      input('country', 'Issuing country (2-letter code)', { pattern: '[A-Za-z]{2}', required: true }),
      h('label', {}, 'Document type', h('select', { name: 'type' }, ['Passport', 'National ID', 'Driving licence'].map(t => h('option', {}, t)))),
      input('number', 'Document number', { required: true, autocomplete: 'off' }),
      h('label', { class: 'row' }, h('input', { type: 'checkbox', name: 'confirm', required: true }), 'I verified an unexpired adult ID, matching portraits and the handwritten code.')),
      h('button', { class: 'danger', onclick: async () => { await api('decision', { uid, result: 'reject' }); D.operatorConsole() } }, 'Reject and delete submission'))
  }

  D.operatorConsole = async function operatorConsole() {
    const r = await api('admin', { search: '' })
    const act = (action, uid, text) => async () => {
      if (!confirm(text)) return
      try { await api(action, { uid }); notify('Done'); D.operatorConsole() } catch (e) { notify(e.message) }
    }
    modal('Operator console',
      h('h3', {}, `Identity reviews (${r.pending.length})`),
      r.pending.length ? r.pending.map(p => h('button', { class: 'secondary', onclick: () => review(p.uid) }, 'Review ' + p.uid.slice(0, 8))) : h('p', { class: 'muted' }, 'Nothing waiting.'),
      h('h3', {}, `Members (${r.members.length})`),
      r.members.map(m => box(h('b', {}, m.name), ` · ${m.role}${m.blocked ? ' · blocked' : ''} · `, h('small', {}, m.uid.slice(0, 8)),
        h('div', { class: 'row-actions' },
          h('button', { class: 'secondary', onclick: act(m.blocked ? 'release' : 'block', m.uid, (m.blocked ? 'Unblock ' : 'Block ') + m.name + '?') }, m.blocked ? 'Unblock' : 'Block'),
          D.state.me.canImpersonate && h('button', { onclick: async () => { await api('impersonate', { uid: m.uid }); closeModal(); location.hash = '#/'; await D.refresh() } }, 'View as'),
          h('button', { class: 'danger', onclick: act('terminate', m.uid, 'Permanently terminate ' + m.name + ' and delete their content?') }, 'Terminate')))))
  }
})()

