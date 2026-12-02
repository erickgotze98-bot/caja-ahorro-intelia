# Mi Caja

Aplicación web privada para administrar ahorros y préstamos. Usa HTML, JavaScript y Tailwind CSS, con compilación de rutas relativas para GitHub Pages y uso como PWA.

## Funciones

- Inicio de sesión con Supabase Auth en cada apertura de la página; una sesión que quedó guardada no abre la caja automáticamente. Si el perfil exige cambio de contraseña, se bloquea la app hasta validar la contraseña actual y guardar una nueva.
- Recuperación de acceso por correo desde la pantalla de inicio; el enlace abre un formulario para crear una contraseña nueva sin conocer la anterior.
- Modo de simulación local con un botón claramente marcado; usa datos ficticios, cambia las fechas de temporada según el año y no consulta ni escribe datos reales de Supabase.
- Resumen financiero sin alta de contactos, movimientos por mes, pendientes de cobro, préstamos activos y contactos. Los formularios de altas solo aparecen al pulsar Agregar.
- Calendario por caja y mes, con semanas marcadas por ahorros o pagos, detalle semanal, acceso rápido a registros y salto por semana `#S…`.
- Calendario individual por contacto con todas las fechas históricas de aportaciones y abonos. Las plantillas de WhatsApp incluyen saludo, aviso general y estado de cuenta.
- Frecuencia semanal o quincenal guardada por socio. Pendientes compara el periodo vigente con los movimientos registrados y ofrece un recordatorio directo.
- Préstamos con 5% simple por cada periodo completo de 15 días, sobre el capital pendiente. Los réditos no se suman al capital y cada abono se aplica primero a réditos y después a capital. Los abonos de préstamo se registran en sábado y siguen el orden de pagos ya guardados.
- Cola offline en IndexedDB por cuenta. Conserva el mismo `p_id` y los datos originales; cada movimiento rechazado muestra el motivo y permite corregirse o descartarse sin detener los demás.
- Temporadas automáticas de diciembre a noviembre, historial anual y conciliación final al entregar, con tolerancia de $10 y reparto proporcional calculado por el backend.

## Supabase y seguridad

La app usa la Project URL y la llave publicable proporcionadas para Mi Caja. La llave publicable está pensada para clientes web. Nunca añadas la `service_role` key ni contraseñas al repositorio o al navegador. Los cambios de datos se realizan por funciones RPC protegidas por RLS y con `p_id`; el cliente guarda atómicamente en IndexedDB el folio del alta de contactos para que otra pestaña del mismo dispositivo también reutilice el folio si se pierde la respuesta de red.

Aplica las migraciones del repositorio en orden, incluidas las migraciones de interés, orden de anulaciones, alta de contactos y 20261201120000_contact_contribution_frequency.sql, antes de usar los nuevos cálculos y la frecuencia de aportación. La migración de interés se detiene si detecta préstamos previos sin conciliación; revisa las cuentas existentes antes de reintentarla.

## Desarrollo local

Requiere Node.js y npm.

```sh
npm install
npm run build
npx http-server dist -p 4173
```

Abre `http://localhost:4173`. Para usar el modo sin conexión, abre la app con internet, inicia sesión y deja que carguen los datos. Si cierras o recargas la página, tendrás que iniciar sesión otra vez; necesitas conexión para volver a entrar después de una apertura nueva. Mientras mantengas la app abierta, puede encolar los movimientos admitidos si se pierde la señal.

## Publicación en GitHub Pages

El workflow `.github/workflows/deploy-pages.yml` compila con `npm ci` y `npm run build`, valida `dist/` y publica en GitHub Pages con cada push a `main`. En GitHub, selecciona **Settings → Pages → Build and deployment → Source → GitHub Actions**.

URL publicada: <https://erickgotze98-bot.github.io/caja-ahorro-intelia/>.

## Instalar en el celular

Abre el enlace publicado en Chrome o Safari y selecciona **Añadir a pantalla de inicio**. La pantalla abre sin conexión después de cargarla una vez; para operar con Supabase, la sesión debe haberse iniciado en ese dispositivo.

Para preparar Capacitor:

```sh
npm install @capacitor/core @capacitor/cli
npx cap add android
npx cap sync
```

`capacitor.config.ts` usa `dist` como directorio web.

## Notas operativas

- Las operaciones nuevas de préstamo requieren conexión. La cola offline conserva el folio idempotente para los abonos y movimientos permitidos.
- El interés se reconoce en la base antes de registrar cada abono: 5% por cada periodo completo de 15 días sobre el capital pendiente. Una fecha de abono anterior a otro pago ya guardado se rechaza para no alterar el orden del cálculo.
- Para mantener consistente el historial de réditos, los abonos de un préstamo se anulan del más reciente al más antiguo. La app bloquea el botón de anulación en pagos anteriores y Supabase aplica la misma regla.
- La base sigue siendo la autoridad final para fechas, saldos, RLS, permisos e idempotencia. El frontend valida y explica los rechazos, pero no sustituye esas reglas.
- Los movimientos en cola y la caché de datos quedan en IndexedDB separados por cuenta. El almacenamiento local del navegador no está cifrado; usa bloqueo del dispositivo y evita compartir el perfil del navegador.
- Los teléfonos de contacto permanecen locales en cada dispositivo. La frecuencia semanal/quincenal está guardada en Supabase.
