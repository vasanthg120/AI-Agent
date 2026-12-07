import { BadRequestException, NotFoundException } from '@nestjs/common';
import { getConnectionToken, getModelToken, MongooseModule } from '@nestjs/mongoose';
import { Test } from '@nestjs/testing';
import { Connection, Model, Types } from 'mongoose';
import { DealsService } from './deals.service';
import { Deal, DealDocument, DealSchema } from './schemas/deal.schema';

// Against a real Mongo: on a deal synced from a CRM, the fields the sync owns can't be edited in Haive (the next sync
// would silently undo it — the status would then be entered twice and disagree between pages). Native deals stay editable.
describe('deals: fields the CRM sync owns (real Mongo)', () => {
  let connection: Connection;
  let dealModel: Model<DealDocument>;
  let deals: DealsService;
  const org = new Types.ObjectId().toString();
  const other = new Types.ObjectId().toString();

  beforeAll(async () => {
    const uri = process.env.MONGODB_URI ?? process.env.MONGO_URI;
    if (!uri) throw new Error('MONGODB_URI/MONGO_URI must be set to run these integration tests.');
    const moduleRef = await Test.createTestingModule({
      imports: [MongooseModule.forRoot(uri), MongooseModule.forFeature([{ name: Deal.name, schema: DealSchema }])],
    }).compile();
    connection = moduleRef.get(getConnectionToken());
    dealModel = moduleRef.get(getModelToken(Deal.name));
    deals = new DealsService(dealModel);
  });

  afterAll(async () => {
    await dealModel.deleteMany({ organizationId: { $in: [org, other] } });
    await connection.close();
  });

  it('refuses the sync-owned fields on a synced deal, allows the rest, and leaves native deals alone', async () => {
    const synced = await dealModel.create({ organizationId: org, dataSourceId: 'src-1', externalId: 'H-1', name: 'Hoops sale', dealStatus: 'open', monetaryValue: 100 });
    const native = await dealModel.create({ organizationId: org, name: 'Walk-in', dealStatus: 'open', monetaryValue: 50 });

    await expect(deals.update(synced._id.toString(), org, { dealStatus: 'won' } as never)).rejects.toBeInstanceOf(BadRequestException);
    await expect(deals.update(synced._id.toString(), org, { monetaryValue: 1, stageId: 'x' } as never)).rejects.toThrow(/monetaryValue, stageId .*the sync owns these fields/);
    expect((await dealModel.findById(synced._id).lean())!.dealStatus).toBe('open');

    // What the sync doesn't own stays editable on a synced deal.
    await expect(deals.update(synced._id.toString(), org, { lostReason: 'Price' } as never)).resolves.toMatchObject({ lostReason: 'Price' });

    // A native deal: unchanged behaviour.
    await expect(deals.update(native._id.toString(), org, { dealStatus: 'won' } as never)).resolves.toMatchObject({ dealStatus: 'won' });

    // Another organization never learns the deal exists, synced or not.
    await expect(deals.update(synced._id.toString(), other, { dealStatus: 'won' } as never)).rejects.toBeInstanceOf(NotFoundException);
  });
});
