#import "LoungeMenuView.h"

#import <React/RCTConversions.h>
#import <react/renderer/components/LoungeNativeSpec/ComponentDescriptors.h>
#import <react/renderer/components/LoungeNativeSpec/EventEmitters.h>
#import <react/renderer/components/LoungeNativeSpec/Props.h>

using namespace facebook::react;

@implementation LoungeMenuView {
	UIButton *_button;
}

+ (ComponentDescriptorProvider)componentDescriptorProvider {
	return concreteComponentDescriptorProvider<LoungeMenuComponentDescriptor>();
}

- (instancetype)initWithFrame:(CGRect)frame {
	if (self = [super initWithFrame:frame]) {
		static const auto defaults = std::make_shared<const LoungeMenuProps>();
		_props = defaults;
		_button = [UIButton buttonWithType:UIButtonTypeCustom];
		_button.autoresizingMask =
			UIViewAutoresizingFlexibleWidth | UIViewAutoresizingFlexibleHeight;
		_button.frame = self.bounds;
		[_button addTarget:self action:@selector(tapped) forControlEvents:UIControlEventTouchUpInside];
		[_button addTarget:self
					action:@selector(pressed)
		  forControlEvents:UIControlEventTouchDown | UIControlEventTouchDragEnter];
		[_button addTarget:self
					action:@selector(released)
		  forControlEvents:UIControlEventTouchUpInside | UIControlEventTouchUpOutside |
						   UIControlEventTouchCancel | UIControlEventTouchDragExit];
		[self addSubview:_button];
	}
	return self;
}

- (NSObject *)accessibilityElement { return _button; }

- (void)layoutSubviews {
	[super layoutSubviews];
	_button.frame = self.bounds;
}

- (void)mountChildComponentView:(UIView<RCTComponentViewProtocol> *)childComponentView
						  index:(NSInteger)index {
	childComponentView.userInteractionEnabled = NO;
	childComponentView.accessibilityElementsHidden = YES;
	[self insertSubview:childComponentView atIndex:index];
	[self bringSubviewToFront:_button];
}

- (void)unmountChildComponentView:(UIView<RCTComponentViewProtocol> *)childComponentView
							index:(NSInteger)index {
	childComponentView.userInteractionEnabled = YES;
	childComponentView.accessibilityElementsHidden = NO;
	[childComponentView removeFromSuperview];
}

- (std::shared_ptr<const LoungeMenuEventEmitter>)emitter {
	return std::static_pointer_cast<const LoungeMenuEventEmitter>(_eventEmitter);
}

- (void)tapped {
	const auto &props = *std::static_pointer_cast<const LoungeMenuProps>(_props);
	if (props.opensOnLongPress && _eventEmitter) {
		[self emitter]->onTap({.longPress = false});
	}
}

- (void)pressed { [self fadeTo:0.55]; }
- (void)released { [self fadeTo:1]; }

- (void)fadeTo:(CGFloat)alpha {
	[UIView animateWithDuration:0.16
						  delay:0
						options:UIViewAnimationOptionBeginFromCurrentState |
								UIViewAnimationOptionAllowUserInteraction
					 animations:^{
						 for (UIView *view in self.subviews) {
							 if (view != self->_button) view.alpha = alpha;
						 }
					 }
					 completion:nil];
}

- (UIAction *)actionFor:(const LoungeMenuItemsStruct &)item {
	NSString *identifier = RCTNSStringFromString(item.id);
	__weak LoungeMenuView *weakSelf = self;
	UIImage *image =
		item.icon.empty() ? nil : [UIImage systemImageNamed:RCTNSStringFromString(item.icon)];
	UIAction *action = [UIAction actionWithTitle:RCTNSStringFromString(item.title)
										   image:image
									  identifier:nil
										 handler:^(UIAction *selected) {
											 LoungeMenuView *view = weakSelf;
											 if (!view || !view->_eventEmitter) return;
											 [view emitter]->onSelect(
												 {.id = std::string(identifier.UTF8String)});
										 }];
	if (!item.subtitle.empty()) {
		action.subtitle = RCTNSStringFromString(item.subtitle);
	}
	action.state = item.checked ? UIMenuElementStateOn : UIMenuElementStateOff;
	UIMenuElementAttributes attributes = 0;
	if (item.destructive) attributes |= UIMenuElementAttributesDestructive;
	if (item.disabled) attributes |= UIMenuElementAttributesDisabled;
	action.attributes = attributes;
	return action;
}

- (UIMenu *)menuFor:(const LoungeMenuProps &)props {
	NSMutableArray<NSString *> *order = [NSMutableArray new];
	NSMutableDictionary<NSString *, NSMutableArray<UIMenuElement *> *> *sections =
		[NSMutableDictionary new];
	NSMutableDictionary<NSString *, NSMutableArray<UIMenuElement *> *> *submenus =
		[NSMutableDictionary new];
	NSMutableDictionary<NSString *, NSNumber *> *slots = [NSMutableDictionary new];
	NSMutableDictionary<NSString *, NSString *> *icons = [NSMutableDictionary new];
	for (const auto &item : props.items) {
		NSString *section = RCTNSStringFromString(item.section);
		if (!sections[section]) {
			sections[section] = [NSMutableArray new];
			[order addObject:section];
		}
		UIAction *action = [self actionFor:item];
		if (item.submenu.empty()) {
			[sections[section] addObject:action];
			continue;
		}
		NSString *key = [NSString
			stringWithFormat:@"%@\n%@", section, RCTNSStringFromString(item.submenu)];
		if (!submenus[key]) {
			submenus[key] = [NSMutableArray new];
			slots[key] = @(sections[section].count);
			icons[key] = RCTNSStringFromString(item.submenuIcon);
			[sections[section] addObject:[UIMenu menuWithTitle:@"" children:@[]]];
		}
		[submenus[key] addObject:action];
	}
	for (NSString *key in submenus) {
		NSArray<NSString *> *parts = [key componentsSeparatedByString:@"\n"];
		NSString *selected = @"";
		for (UIMenuElement *element in submenus[key]) {
			if (((UIAction *)element).state == UIMenuElementStateOn) selected = element.title;
		}
		UIMenu *submenu = [UIMenu menuWithTitle:parts[1]
										  image:icons[key].length
													? [UIImage systemImageNamed:icons[key]]
													: nil
									 identifier:nil
										options:0
									   children:submenus[key]];
		submenu.subtitle = selected.length ? selected : nil;
		sections[parts[0]][slots[key].unsignedIntegerValue] = submenu;
	}
	NSMutableArray<UIMenuElement *> *children = [NSMutableArray new];
	for (NSString *section in order) {
		if (order.count == 1) {
			[children addObjectsFromArray:sections[section]];
		} else {
			[children addObject:[UIMenu menuWithTitle:@""
												image:nil
										   identifier:nil
											  options:UIMenuOptionsDisplayInline
											 children:sections[section]]];
		}
	}
	return [UIMenu menuWithTitle:RCTNSStringFromString(props.title) children:children];
}

- (void)updateProps:(const Props::Shared &)props oldProps:(const Props::Shared &)oldProps {
	const auto &next = *std::static_pointer_cast<const LoungeMenuProps>(props);
	_button.menu = next.items.empty() ? nil : [self menuFor:next];
	_button.showsMenuAsPrimaryAction = !next.opensOnLongPress;
	_button.enabled = !next.disabled;
	[super updateProps:props oldProps:oldProps];
}

- (void)prepareForRecycle {
	[super prepareForRecycle];
	_button.menu = nil;
}

@end

Class<RCTComponentViewProtocol> LoungeMenuCls(void) { return LoungeMenuView.class; }
