use async_channel::{Receiver, Sender};
use std::{collections::HashSet, ffi::c_void, path::PathBuf};
use uuid::Uuid;
use windows::{
    Data::Xml::Dom::XmlDocument,
    UI::Notifications::{NotificationMirroring, ToastNotification, ToastNotificationManager},
    Win32::{
        Foundation::{CLASS_E_NOAGGREGATION, E_POINTER},
        System::Com::{
            CLSCTX_LOCAL_SERVER, CoRegisterClassObject, CoRevokeClassObject, IClassFactory,
            IClassFactory_Impl, REGCLS_MULTIPLEUSE,
        },
        UI::Notifications::{
            INotificationActivationCallback, INotificationActivationCallback_Impl,
            NOTIFICATION_USER_INPUT_DATA,
        },
    },
    core::{BOOL, GUID, HSTRING, IUnknown, Interface, PCWSTR, Ref, Result as WinResult, implement},
};
use winreg::{RegKey, enums::HKEY_CURRENT_USER};

#[derive(Clone)]
struct Target {
    app: String,
    session: Uuid,
    rooms: Sender<Uuid>,
}
#[implement(INotificationActivationCallback)]
struct Activation(Target);
impl INotificationActivationCallback_Impl for Activation_Impl {
    fn Activate(
        &self,
        app: &PCWSTR,
        args: &PCWSTR,
        _: *const NOTIFICATION_USER_INPUT_DATA,
        _: u32,
    ) -> WinResult<()> {
        if app.is_null() || args.is_null() || unsafe { app.to_string()? } != self.0.app {
            return Ok(());
        }
        let args = unsafe { args.to_string()? };
        if let Some((session, room)) = args.split_once('/')
            && Uuid::parse_str(session) == Ok(self.0.session)
            && let Ok(room) = Uuid::parse_str(room)
        {
            let _ = self.0.rooms.try_send(room);
        }
        Ok(())
    }
}
#[implement(IClassFactory)]
struct Factory(Target);
impl IClassFactory_Impl for Factory_Impl {
    fn CreateInstance(
        &self,
        outer: Ref<'_, IUnknown>,
        iid: *const GUID,
        out: *mut *mut c_void,
    ) -> WinResult<()> {
        if iid.is_null() || out.is_null() {
            return Err(E_POINTER.into());
        }
        unsafe {
            *out = std::ptr::null_mut();
        }
        if !outer.is_null() {
            return Err(CLASS_E_NOAGGREGATION.into());
        }
        let activation: INotificationActivationCallback = Activation(self.0.clone()).into();
        unsafe { activation.query(iid, out).ok() }
    }
    fn LockServer(&self, _: BOOL) -> WinResult<()> {
        Ok(())
    }
}

pub(super) struct Notifications {
    app: HSTRING,
    session: Uuid,
    cookie: u32,
    posted: HashSet<Uuid>,
}
fn register(app: &str, clsid: GUID) -> std::io::Result<()> {
    let classes = RegKey::predef(HKEY_CURRENT_USER);
    let clsid = format!("{{{clsid:?}}}");
    let (server, _) =
        classes.create_subkey(format!(r"Software\Classes\CLSID\{clsid}\LocalServer32"))?;
    server.set_value(
        "",
        &format!(
            "\"{}\" --toast-activation",
            std::env::current_exe()?.display()
        ),
    )?;
    let (identity, _) = classes.create_subkey(format!(r"Software\Classes\AppUserModelId\{app}"))?;
    identity.set_value("DisplayName", &"AX Workspace")?;
    identity.set_value("CustomActivator", &clsid)?;
    if let Some(root) = std::env::var_os("LOCALAPPDATA") {
        let path = PathBuf::from(root).join(if cfg!(feature = "client-test") {
            "AX Workspace Test"
        } else {
            "AX Workspace"
        });
        std::fs::create_dir_all(&path)?;
        let logo = path.join("notification.png");
        std::fs::write(&logo, include_bytes!("../../web/public/pwa/icon-192.png"))?;
        identity.set_value("IconUri", &logo.as_os_str())?;
    }
    Ok(())
}
const APP: &str = if cfg!(feature = "client-test") {
    "com.axstarter.workspace.test"
} else {
    "com.axstarter.workspace"
};
const ACTIVATOR: u128 = if cfg!(feature = "client-test") {
    0x32989f1a_9ad9_4911_a09e_dfcc8fe13f1d
} else {
    0x7a8ed083_ba4b_42c7_854e_d9b69e358506
};
pub(super) fn identify_process() {
    let app: Vec<_> = APP.encode_utf16().chain(Some(0)).collect();
    unsafe {
        windows_sys::Win32::UI::Shell::SetCurrentProcessExplicitAppUserModelID(app.as_ptr());
    }
}
impl Notifications {
    pub(super) fn start() -> Result<(Self, Receiver<Uuid>), Box<dyn std::error::Error>> {
        let (app, id) = (APP, ACTIVATOR);
        let clsid = GUID::from_u128(id);
        register(app, clsid)?;
        let (tx, rx) = async_channel::unbounded();
        let session = Uuid::new_v4();
        let factory: IClassFactory = Factory(Target {
            app: app.into(),
            session,
            rooms: tx,
        })
        .into();
        let cookie = unsafe {
            CoRegisterClassObject(&clsid, &factory, CLSCTX_LOCAL_SERVER, REGCLS_MULTIPLEUSE)?
        };
        Ok((
            Self {
                app: app.into(),
                session,
                cookie,
                posted: HashSet::new(),
            },
            rx,
        ))
    }
    pub(super) fn reconcile(&mut self, unread: &[Uuid]) {
        let obsolete: Vec<_> = self
            .posted
            .iter()
            .filter(|id| !unread.contains(id))
            .copied()
            .collect();
        for id in obsolete {
            self.clear(id);
        }
    }
    pub(super) fn posted(&self, id: Uuid) -> bool {
        self.posted.contains(&id)
    }
    pub(super) fn show(&mut self, room: Uuid, title: &str, detail: &str) -> WinResult<()> {
        let xml = XmlDocument::new()?;
        xml.LoadXml(&HSTRING::from(format!(r#"<toast launch="{}/{}"><visual><binding template="ToastGeneric"><text/><text/></binding></visual></toast>"#, self.session, room)))?;
        let nodes = xml.GetElementsByTagName(&HSTRING::from("text"))?;
        for (index, value) in [title, detail].into_iter().enumerate() {
            nodes
                .Item(index as u32)?
                .SetInnerText(&HSTRING::from(value))?;
        }
        let toast = ToastNotification::CreateToastNotification(&xml)?;
        toast.SetTag(&HSTRING::from(room.to_string()))?;
        toast.SetGroup(&HSTRING::from(self.session.to_string()))?;
        toast.SetNotificationMirroring(NotificationMirroring::Disabled)?;
        ToastNotificationManager::CreateToastNotifierWithId(&self.app)?.Show(&toast)?;
        self.posted.insert(room);
        Ok(())
    }
    pub(super) fn clear(&mut self, room: Uuid) {
        if !self.posted.remove(&room) {
            return;
        }
        if let Ok(history) = ToastNotificationManager::History() {
            let _ = history.RemoveGroupedTagWithId(
                &HSTRING::from(room.to_string()),
                &HSTRING::from(self.session.to_string()),
                &self.app,
            );
        }
    }
}
impl Drop for Notifications {
    fn drop(&mut self) {
        unsafe {
            let _ = CoRevokeClassObject(self.cookie);
        }
        if let Ok(history) = ToastNotificationManager::History() {
            let _ = history.RemoveGroupWithId(&HSTRING::from(self.session.to_string()), &self.app);
        }
    }
}
