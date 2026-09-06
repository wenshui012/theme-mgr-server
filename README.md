# Theme Manager Server Plugin

Server-side storage backend for the SillyTavern Theme Manager extension.

Install this folder into:

```text
SillyTavern/plugins/theme-manager/
```

Routes are mounted by SillyTavern under:

```text
/api/plugins/theme-manager/
```

Endpoints:

- `GET /status`
- `GET /data`
- `PUT /data`
- `GET /avatars/state`
- `PUT /avatars/manifest` (dataset ID + revision CAS)
- `POST /images`
- `POST /images/batch-fetch`
- `GET /images/:name`
- `POST /gc`
