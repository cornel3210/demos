import {
  api,
  actions,
  forms,
  modal,
  input,
  submit,
  button,
  esc,
  image,
  icon,
  dialog,
  demoRole,
  notify,
} from './ui.js'

const pass = input(
  'password',
  'Parolă operator',
  '',
  'password',
  'required minlength="12" maxlength="128"',
)
const code = input(
  'code',
  'Cod primit prin e-mail',
  '',
  'text',
  'required inputmode="numeric" autocomplete="one-time-code"',
)
export function identity(state, refresh) {
  let after
  const login = (next) => {
    after = next
    modal(
      'Autentificare',
      `<form id="login">
    ${input('handle', 'E-mail', '', 'email')}${submit('Continuă cu cheia de acces')}
    ${button('signup', 'Creează cont', 'outline')}
    ${button('operator', state.setup ? 'Configurează operatorul' : 'Acces operator')}
    </form>`,
    )
  }
  async function signed() {
    await refresh()
    if (!state.user) throw Error('Autentificarea nu a fost finalizată.')
    const next = after
    after = null
    if (next) return next()
    actions.account()
  }
  async function authenticate(mode, data = {}) {
    if (!window.PublicKeyCredential?.parseCreationOptionsFromJSON)
      throw Error('Folosește un browser actualizat cu suport passkey.')
    const { options, enroll, emailRequired } = await api('options', {
      mode,
      handle: data.handle,
      code: data.code,
    })
    if (emailRequired)
      return modal('Verifică e-mailul', `<form id="linkedLogin">${code}${submit('Continuă')}</form>`)
    const credential = enroll
      ? await navigator.credentials.create({
          publicKey: PublicKeyCredential.parseCreationOptionsFromJSON(options),
        })
      : await navigator.credentials.get({
          publicKey: PublicKeyCredential.parseRequestOptionsFromJSON(options),
        })
    const result = await api('finish', {
      response: credential.toJSON(),
      password: data.password,
      bootstrap: data.bootstrap,
    })
    if (result.activationRequired)
      return modal(
        'Activează contul',
        `<form id="activate"><p>Introdu al doilea cod primit prin e-mail.</p>${code}${submit('Continuă')}</form>`,
      )
    if (result.factorRequired)
      return modal(
        'Verificare suplimentară',
        `<form id="factor">${result.email ? input('emailCode', 'Cod e-mail') : ''}${result.totp ? input('totp', 'Cod aplicație') : ''}${submit('Verifică')}</form>`,
      )
    return signed()
  }
  Object.assign(actions, {
    roles: () =>
      modal(
        'Profiluri de test',
        `<div class="stack">
      <p>Comenzi și meniuri separate de site. Fără plăți sau livrări reale.</p>
      <a class="primary" href="/?demo=customer">Client demo</a>
      <a class="primary" href="/?demo=business">Restaurant demo</a>
      ${state.user?.demoRole === 'admin' ? button('metrics', 'Indicatori demo', 'outline') : ''}
      <a class="outline" href="/?demo=admin">Administrator demo</a>
      <a href="/">Înapoi la site</a></div>`,
      ),
    login: () => login(),
    revalidate: (status) => {
      if (demoRole)
        return modal(
          'Verifică identitatea',
          '<a class="primary wide" href="/">Reautentifică operatorul</a>',
        )
      if (status === 401) return login()
      modal(
        'Verifică identitatea',
        `<form id="verify"><p>Confirmă cheia de acces, apoi reia ultima acțiune.</p>${state.user?.operator ? pass : ''}${submit('Verifică')}</form>`,
      )
    },
    signup: () =>
      modal(
        'Creează cont',
        state.setup || !state.mailEnabled
          ? '<p>Înscrierile se deschid după configurarea operatorului și a e-mailului.</p>'
          : `<form id="signup"><p>Ai nevoie de 18 ani împliniți, o cheie de acces, un act de identitate și un selfie. Operatorul verifică cererea înainte de activare.</p>${input('email', 'E-mail', '', 'email')}${submit('Trimite codul')}</form>`,
      ),
    operator: () =>
      modal(
        'Operator',
        `<form id="operator">${state.setup ? input('bootstrap', 'Cod inițial', '', 'password') : ''}${pass}${submit('Continuă cu cheia de acces')}</form>`,
      ),
    logout: async () => {
      await api('logout')
      after = null
      dialog.close()
      await refresh()
      notify('Te-ai deconectat.')
    },
    account: () => {
      if (!state.user) return login()
      const role = state.user.demoRole
      if (role)
        return modal(
          state.user.name,
          `<div class="stack">
        ${role === 'customer' ? button('history', 'Comenzile mele', 'outline') : role === 'business' ? button('business', 'Restaurantul meu', 'outline') : ''}
        ${button('roles', 'Schimbă rolul', 'primary')}<a href="/">Ieși din demo</a></div>`,
        )
      modal(
        state.user.name,
        `<div class="stack">${button('history', icon('receipt-text') + ' Comenzile mele', 'outline')}${button('business', icon('store') + ' Restaurantul meu', 'outline')}${state.user.operator ? button('admin', 'Verificări de identitate', 'outline') + button('metrics', 'Indicatori', 'outline') : ''}${state.user.canTest ? '<a class="primary" href="/?demo=admin">Testează profilurile demo</a>' : ''}${button('logout', 'Deconectare', 'danger')}</div>`,
      )
    },
    metrics: async () => {
      const m = await api('metrics')
      const minutes = (n) => (n == null ? '—' : `${n.toLocaleString('ro-RO')} min`)
      modal(
        'Ultimele 30 de zile',
        `<div class="stack">
        <p>Coșuri convertite: ${m.converted} din ${m.carts} ${m.carts ? `(${Math.round((100 * m.converted) / m.carts)}%)` : ''}</p>
        <p>Comenzi refuzate: ${m.rejected} din ${m.placed}</p>
        <p>Timp mediu până la acceptare: ${minutes(m.acceptance)}</p>
        <p>Abatere medie față de ultima oră estimată: ${minutes(m.deviation)}</p>
        ${button(state.user.demoRole ? 'roles' : 'account', 'Înapoi', 'outline')}</div>`,
      )
    },
    admin: async () => {
      const { pending } = await api('admin')
      modal(
        'Cereri în așteptare',
        pending
          .map((p, i) =>
            button(
              'review',
              `Cererea ${i + 1} · ${new Date(p.submitted).toLocaleString('ro-RO')}`,
              'outline wide',
              p.uid,
            ),
          )
          .join('') || 'Nu sunt cereri.',
      )
    },
    review: async (uid) => {
      const r = await api('review', { uid })
      modal(
        'Verifică identitatea',
        `<form id="decision"><b>${esc(r.name)} · ${esc(r.code)}</b>
       ${[r.document, r.selfie].map((src) => `<img width="100%" alt="Dovadă privată" src="data:image/webp;base64,${src}">`).join('')}
       <input type="hidden" name="uid" value="${esc(uid)}">
       ${input('first', 'Prenume')}${input('last', 'Nume')}${input('dob', 'Data nașterii', '', 'date')}${input('country', 'Țara emitentă', 'RO')}${input('type', 'Tip act', 'CI')}${input('number', 'Număr act')}
       <label class="row"><input type="checkbox" required> Confirm actul, asemănarea și codul</label>
       ${submit('Aprobă')}${button('reject', 'Respinge', 'danger', uid)}</form>`,
      )
    },
    reject: async (uid) => {
      if (confirm('Respingi cererea?')) {
        await api('decision', { uid, result: 'reject' })
        await actions.admin()
      }
    },
  })
  Object.assign(forms, {
    verify: (b) => authenticate('verify', b),
    login: (b) => authenticate('login', b),
    operator: (b) => authenticate(state.setup ? 'setup' : 'login', { ...b, handle: 'operator' }),
    signup: async (b) => {
      await api('email', b)
      modal('Verifică e-mailul', `<form id="join">${code}${submit('Creează cheia de acces')}</form>`)
    },
    join: (b) => authenticate('join', b),
    linkedLogin: (b) => authenticate('linkedLogin', b),
    factor: async (b) => {
      await api('factor', b)
      await signed()
    },
    activate: async (b) => {
      const result = await api('options', { mode: 'activate', code: b.code })
      const photo = 'accept="image/jpeg,image/webp,image/png" required'
      modal(
        'Verificare identitate',
        `<form id="register"><p>Scrie de mână codul <strong>${esc(result.code)}</strong> pe hârtie și ține-l vizibil în selfie. Imagini distincte, maximum 5 MB fiecare.</p>
     ${input('name', 'Nume afișat', '', 'text', 'required maxlength="60"')}${input('document', 'Act de identitate', '', 'file', photo)}${input('selfie', 'Selfie cu codul', '', 'file', photo)}
     <label class="row"><input required type="checkbox"> Accept verificarea privată de către operator.</label>${submit('Trimite spre aprobare')}</form>`,
      )
    },
    register: async (b) => {
      await api('register', {
        name: b.name,
        consent: true,
        document: await image(b.document, true),
        selfie: await image(b.selfie, true),
      })
      modal(
        'Cerere trimisă',
        'Autentifică-te cu cheia de acces după aprobarea operatorului. Cererea expiră în 72 de ore.',
      )
    },
    decision: async (b) => {
      const submit = (distinct) => api('decision', { ...b, result: 'approve', confirm: true, distinct })
      let r = await submit(false)
      if (
        r.warning &&
        !r.duplicate &&
        confirm('Posibilă identitate repetată. Ai verificat manual că este o altă persoană?')
      )
        r = await submit(true)
      if (r.warning) throw Error(r.warning)
      await actions.admin()
    },
  })
  return login
}
