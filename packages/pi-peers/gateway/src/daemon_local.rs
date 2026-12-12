//! Local session requests: registration, discovery and descriptor publication.
use super::{
    BufferClass, ConnectionId, Daemon, Instant, Permission, Value, Watch, encoded_length, json,
    member, wire,
};

impl Daemon {
    pub(super) fn handle(&mut self, id: ConnectionId, request: Value) {
        if request["op"] == "result" {
            self.reply(id, request);
            return;
        }
        if request["op"] == "roster.event" {
            self.fail(id);
            return;
        }
        let registered = self
            .clients
            .get(&id)
            .is_some_and(|client| client.descriptor.is_some());
        if request["op"] == "gateway.restart" {
            if !self.managed
                || request["expectedMachineId"] != self.config.machine_id
                || self.restart.is_some()
            {
                self.fail(id);
            } else {
                self.restart = Some((id, Instant::now() + std::time::Duration::from_secs(2)));
                self.respond(id, &request, json!({"tag":"ok","value":{}}));
                if let Some(client) = self.clients.get_mut(&id) {
                    client.closing = true;
                }
            }
            return;
        }
        if request["op"] == "register" {
            self.register(id, &request);
            return;
        }
        if !registered {
            self.fail(id);
            return;
        }
        if self
            .forwards
            .values()
            .any(|forward| forward.origin == id && forward.request["rid"] == request["rid"])
            || self
                .clients
                .get(&id)
                .and_then(|client| client.watch.as_ref())
                .is_some_and(|watch| watch.rid == request["rid"].as_str().unwrap_or(""))
        {
            self.fail(id);
            return;
        }
        match request["op"].as_str() {
            Some("close") => {
                self.withdraw(id);
                self.respond(id, &request, json!({"tag":"ok","value":{}}));
                if let Some(client) = self.clients.get_mut(&id) {
                    client.closing = true;
                }
            }
            Some("discover") => self.discover(id, &request),
            Some("unwatch") => {
                if let Some(client) = self.clients.get_mut(&id)
                    && client.watch.as_ref().is_some_and(|watch| {
                        watch.rid == request["watchRid"].as_str().unwrap_or("")
                    })
                {
                    client.watch = None;
                }
                self.respond(id, &request, json!({"tag":"ok","value":{}}));
            }
            Some("send") => self.forward(id, request),
            Some("state.get" | "state.list" | "interest.add" | "interest.remove") => {
                self.reject(id, &request, "forbidden", None);
            }
            _ => self.fail(id),
        }
    }

    pub(super) fn register(&mut self, id: ConnectionId, request: &Value) {
        if let Some(expected) = request.get("expectedConfigSha256")
            && (!self.managed || self.config.loaded_config_sha256.as_deref() != expected.as_str())
        {
            self.reject(id, request, "config_mismatch", None);
            return;
        }
        if self
            .clients
            .get(&id)
            .is_some_and(|client| client.descriptor.is_some())
        {
            self.reject(id, request, "already_registered", None);
            return;
        }
        let peer = json!({"machineId":self.config.machine_id,"sessionId":request["sessionId"],"runtimeNonce":request["runtimeNonce"]});
        if self.clients.values().any(|client| {
            client
                .descriptor
                .as_ref()
                .is_some_and(|descriptor| descriptor["peer"] == peer)
        }) {
            self.reject(id, request, "already_registered", None);
            return;
        }
        if self
            .clients
            .values()
            .filter(|client| client.descriptor.is_some())
            .count()
            >= 30
        {
            self.reject(id, request, "overloaded", Some("registrations"));
            return;
        }
        let scopes: Vec<_> = request["scopeIds"]
            .as_array()
            .into_iter()
            .flatten()
            .filter(|scope| {
                scope.as_str().is_some_and(|scope| {
                    self.config
                        .scope_ids
                        .iter()
                        .any(|approved| approved == scope)
                })
            })
            .cloned()
            .collect();
        if scopes.is_empty() {
            self.reject(id, request, "forbidden", None);
            return;
        }
        let descriptor = json!({"peer":peer,"label":request["label"],"scopeIds":scopes});
        if encoded_length(&descriptor).is_none_or(|length| length > 512) {
            self.reject(id, request, "descriptor_too_large", None);
            return;
        }
        let link_events = Some(request["rid"].as_str().unwrap_or("").to_owned());
        if let Some(client) = self.clients.get_mut(&id) {
            client.descriptor = Some(descriptor.clone());
            client.link_events.clone_from(&link_events);
        }
        self.respond(
            id,
            request,
            json!({"tag":"ok","value":{"peer":peer,"scopeIds":scopes}}),
        );
        if let Some(rid) = link_events
            && let Some(frame) = self.link_frame(&rid)
            && !self.queue(id, &frame, BufferClass::Control, None)
        {
            self.fail(id);
        }
        self.publish(&descriptor, "upsert");
        if let Some(link) = self.link.as_mut() {
            link.local_reconnection();
        }
    }

    pub(super) fn descriptor(&self, id: ConnectionId) -> Option<&Value> {
        self.clients.get(&id)?.descriptor.as_ref()
    }
    pub(super) fn eligible(&self, id: ConnectionId, descriptor: &Value, scope: &str) -> bool {
        self.descriptor(id).is_some_and(|own| member(own, scope))
            && member(descriptor, scope)
            && descriptor["peer"]["machineId"]
                .as_str()
                .is_some_and(|machine| self.config.permits(machine, scope, Permission::Push))
    }

    pub(super) fn discover(&mut self, id: ConnectionId, request: &Value) {
        let scopes: Vec<String> = request["scopeIds"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
            .map(str::to_owned)
            .collect();
        // A linked remote's export is already filtered by the caps it grants this node, so local
        // sessions see remote entries without a local grant; local entries still need one.
        if !scopes.iter().all(|scope| {
            self.descriptor(id).is_some_and(|own| member(own, scope))
                && (self.link.is_some()
                    || self
                        .config
                        .permits(&self.config.machine_id, scope, Permission::Discover))
        }) {
            self.reject(id, request, "forbidden", None);
            return;
        }
        let watching = request["watch"] == true;
        if watching
            && self
                .clients
                .get(&id)
                .is_some_and(|client| client.watch.is_some())
        {
            self.reject(id, request, "overloaded", Some("watch"));
            return;
        }
        let generation = self.next_watch_generation;
        if watching {
            let Some(next) = generation.checked_add(1) else {
                self.fail(id);
                return;
            };
            self.next_watch_generation = next;
        }
        let mut peers: Vec<_> = self
            .all_descriptors()
            .into_iter()
            .filter_map(|descriptor| self.discovery_projection(id, descriptor, &scopes))
            .collect();
        peers.sort_by_key(|descriptor| descriptor["peer"].to_string());
        let result = json!({"v":2,"op":"result","rid":request["rid"],"forOp":"discover","outcome":{"tag":"ok","value":{"peers":peers,"watching":watching}}});
        if !self.queue(id, &result, BufferClass::Data, None) {
            self.fail(id);
            return;
        }
        if watching && let Some(client) = self.clients.get_mut(&id) {
            client.watch = Some(Watch {
                rid: request["rid"].as_str().unwrap_or("").to_owned(),
                generation,
                scopes,
                events: 0,
                bytes: 0,
            });
        }
    }

    pub(super) fn publish(&mut self, descriptor: &Value, tag: &str) {
        let watches: Vec<_> = self
            .clients
            .iter()
            .filter_map(|(id, client)| {
                client.watch.as_ref().map(|watch| {
                    (
                        *id,
                        watch.rid.clone(),
                        watch.generation,
                        watch.scopes.clone(),
                    )
                })
            })
            .collect();
        for (id, rid, generation, scopes) in watches {
            let Some(projected) = self.discovery_projection(id, descriptor, &scopes) else {
                continue;
            };
            let event = if tag == "upsert" {
                json!({"tag":"upsert","peer":projected})
            } else {
                json!({"tag":"remove","peer":descriptor["peer"]})
            };
            let event = json!({"v":2,"op":"roster.event","rid":rid,"event":event});
            let bytes = encoded_length(&event).unwrap_or(wire::MAX_BODY) + 4;
            let overflow = self
                .clients
                .get(&id)
                .and_then(|client| client.watch.as_ref())
                .is_none_or(|watch| watch.events >= 256 || watch.bytes + bytes > 128 * 1024);
            let queued = !overflow && self.queue(id, &event, BufferClass::Data, Some(generation));
            if queued
                && tag == "upsert"
                && let Some(remote) = self
                    .clients
                    .get_mut(&id)
                    .and_then(|client| client.remote.as_mut())
            {
                remote.refs.exported(&projected["peer"]);
            }
            if !queued {
                if let Some(client) = self.clients.get_mut(&id) {
                    client.watch = None;
                }
                let invalidated = json!({"v":2,"op":"roster.event","rid":rid,"event":{"tag":"invalidated","reason":"overflow"}});
                if !self.queue(id, &invalidated, BufferClass::Control, None) {
                    self.fail(id);
                }
            } else if let Some(watch) = self
                .clients
                .get_mut(&id)
                .and_then(|client| client.watch.as_mut())
            {
                watch.events += 1;
                watch.bytes += bytes;
            }
        }
    }
}
